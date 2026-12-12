import { describe, expect, it } from "vitest";

import type { CurrentState } from "@/lib/billing/dodo/events";
import type { PreapprovalSnapshot } from "@/lib/billing/mercadopago/client";
import {
  MERCADOPAGO_PROVIDER,
  isPreapprovalEvent,
  reduceMercadoPagoEvent,
} from "@/lib/billing/mercadopago/events";
import type { MercadoPagoEventInput } from "@/lib/billing/mercadopago/events";

/**
 * Reducer de Mercado Pago: preapproval releído por API → `CurrentState`.
 *
 * Lo que se observa acá es la decisión del reducer (resultado y `next`), no la
 * base. El invariante que mandan todas las reglas: el acceso se gana sólo con
 * `authorized`; nada revoca el acceso antes de que termine el período pago.
 *
 * El reloj (`now`) y el resolver de planes se inyectan, así que ningún test
 * depende de la hora real ni de la base.
 */

const NOW = new Date("2026-12-04T12:00:00.000Z");
const EVENT_AT = new Date("2026-12-04T11:00:00.000Z");
const EARLIER = new Date("2026-12-04T10:00:00.000Z");
const NEXT_BILLING = "2027-01-04T12:00:00.000Z";
const PREAPPROVAL_ID = "2c4f9e1a7b3d4c5e6f708192";

/** Todo plan resuelve salvo los que el test marca como desconocidos. */
function planIds(known: string[] = ["free", "starter", "pro"]) {
  return (name: string) => (known.includes(name) ? `plan_${name}` : null);
}

function state(overrides: Partial<CurrentState> = {}): CurrentState {
  return {
    provider: null,
    externalId: null,
    planName: null,
    status: "inactive",
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    lastEventAt: null,
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<PreapprovalSnapshot> = {}
): PreapprovalSnapshot {
  return {
    id: PREAPPROVAL_ID,
    status: "authorized",
    externalReference: "user_123",
    reason: "starter",
    preapprovalPlanId: "2c4f9e1a7b3d4c5e6f708199",
    transactionAmount: 19900,
    currencyId: "COP",
    frequency: 1,
    frequencyType: "months",
    nextBillingDate: NEXT_BILLING,
    ...overrides,
  };
}

function input(overrides: Partial<MercadoPagoEventInput> = {}): MercadoPagoEventInput {
  return {
    eventType: "subscription_preapproval",
    timestamp: EVENT_AT,
    snapshot: snapshot(),
    planName: "pro",
    ...overrides,
  };
}

/** Suscripción vigente de este preapproval: el punto de partida de casi todo. */
function paidState(overrides: Partial<CurrentState> = {}): CurrentState {
  return state({
    provider: MERCADOPAGO_PROVIDER,
    externalId: PREAPPROVAL_ID,
    planName: "pro",
    status: "active",
    currentPeriodEnd: new Date(NEXT_BILLING),
    cancelAtPeriodEnd: false,
    lastEventAt: EARLIER,
    ...overrides,
  });
}

describe("isPreapprovalEvent", () => {
  it("acepta los dos tipos de evento que MP manda para un preapproval", () => {
    expect(isPreapprovalEvent("subscription_preapproval")).toBe(true);
    expect(isPreapprovalEvent("preapproval")).toBe(true);
  });

  it("compara sin distinguir mayúsculas ni espacios de los extremos", () => {
    expect(isPreapprovalEvent(" PreApproval ")).toBe(true);
    expect(isPreapprovalEvent("SUBSCRIPTION_PREAPPROVAL")).toBe(true);
    expect(isPreapprovalEvent("\tsubscription_preapproval\n")).toBe(true);
  });

  it("rechaza cualquier otro tipo de evento", () => {
    const otros = [
      "payment",
      "subscription",
      "subscription_authorized_payment",
      "preapproval_plan",
      "subscription_preapproval_plan",
      "",
      "   ",
    ];

    for (const tipo of otros) {
      expect(isPreapprovalEvent(tipo)).toBe(false);
    }
  });
});

describe("reduceMercadoPagoEvent: guardas en orden", () => {
  it("ignora un evento que no es de preapproval, aunque el snapshot esté autorizado", () => {
    const current = state();

    const result = reduceMercadoPagoEvent(
      input({ eventType: "payment" }),
      current,
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "ignored" });
    expect(result.next).toBeUndefined();
  });

  it("descarta un evento más viejo que el último aplicado", () => {
    const result = reduceMercadoPagoEvent(
      input({ timestamp: EARLIER, snapshot: snapshot({ status: "cancelled" }) }),
      paidState({ lastEventAt: EVENT_AT }),
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "stale" });
    expect(result.next).toBeUndefined();
  });

  it("descarta un evento con la misma marca de tiempo que el último aplicado", () => {
    const result = reduceMercadoPagoEvent(
      input({ timestamp: EARLIER }),
      paidState({ lastEventAt: EARLIER }),
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "stale" });
  });

  it("evalúa la marca de tiempo antes de mapear el status de otro preapproval", () => {
    const result = reduceMercadoPagoEvent(
      input({
        timestamp: EARLIER,
        snapshot: snapshot({ id: "preapproval_otra", status: "cancelled" }),
      }),
      paidState({ lastEventAt: EVENT_AT }),
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "stale" });
  });

  it("aplica un evento posterior al último aplicado", () => {
    const result = reduceMercadoPagoEvent(input(), paidState(), NOW, planIds());

    expect(result.outcome).toBe("applied");
    expect(result.next?.lastEventAt).toEqual(EVENT_AT);
  });

  it("sin marca de tiempo no es stale y deja `now` como último evento", () => {
    const result = reduceMercadoPagoEvent(
      input({ timestamp: null }),
      paidState(),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.lastEventAt).toEqual(NOW);
  });

  it("aplica el snapshot de OTRO preapproval del mismo usuario: los checkouts repetidos no bloquean el pago", () => {
    // Caso H1: el usuario abrió el checkout dos veces y pagó el primero, así
    // que la fila apunta al segundo (abandonado). Para MP la identidad es
    // `external_reference` (este usuario), no el id: el snapshot autorizado que
    // la API reporta se aplica igual, y la fila adopta el preapproval pagado.
    const current = paidState({
      externalId: "preapproval_abandonado",
      planName: null,
      status: "pending",
      currentPeriodEnd: null,
      lastEventAt: EARLIER,
    });

    const result = reduceMercadoPagoEvent(
      input({
        planName: "starter",
        snapshot: snapshot({
          id: "preapproval_pagado",
          externalReference: "user_123",
          status: "authorized",
        }),
      }),
      current,
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.externalId).toBe("preapproval_pagado");
    expect(result.next?.status).toBe("active");
    expect(result.next?.planName).toBe("starter");
    expect(result.next?.currentPeriodEnd).toEqual(new Date(NEXT_BILLING));
  });

  it("un usuario sin id externo adopta el id del snapshot", () => {
    const result = reduceMercadoPagoEvent(
      input(),
      state({ planName: "pro", status: "inactive" }),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.externalId).toBe(PREAPPROVAL_ID);
  });

  it("no descarta el evento del mismo preapproval que ya está aplicado", () => {
    const result = reduceMercadoPagoEvent(input(), paidState(), NOW, planIds());

    expect(result.outcome).toBe("applied");
  });
});

describe("reduceMercadoPagoEvent: mapeo de status", () => {
  it("authorized activa el plan del llamador y cierra el período en next_billing_date", () => {
    const result = reduceMercadoPagoEvent(
      input({ planName: "starter" }),
      state({ lastEventAt: EARLIER }),
      NOW,
      planIds()
    );

    expect(result).toEqual({
      outcome: "applied",
      next: {
        provider: "mercadopago",
        externalId: PREAPPROVAL_ID,
        planName: "starter",
        status: "active",
        currentPeriodEnd: new Date(NEXT_BILLING),
        cancelAtPeriodEnd: false,
        lastEventAt: EVENT_AT,
      },
    });
  });

  it("authorized sin plan del evento conserva el plan actual", () => {
    const result = reduceMercadoPagoEvent(
      input({ planName: null }),
      paidState(),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.planName).toBe("pro");
    expect(result.next?.status).toBe("active");
  });

  it("authorized con next_billing_date ilegible deja el fin de período en null, nunca Invalid Date", () => {
    const result = reduceMercadoPagoEvent(
      input({ snapshot: snapshot({ nextBillingDate: "no-es-una-fecha" }) }),
      state({ lastEventAt: EARLIER }),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.currentPeriodEnd).toBeNull();
    expect(result.next?.currentPeriodEnd).not.toBeInstanceOf(Date);
  });

  it("pending queda pendiente y no otorga plan", () => {
    const result = reduceMercadoPagoEvent(
      input({ planName: "starter", snapshot: snapshot({ status: "pending" }) }),
      paidState({ planName: "pro", status: "cancelled", cancelAtPeriodEnd: true }),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next).toEqual({
      provider: "mercadopago",
      externalId: PREAPPROVAL_ID,
      planName: "pro",
      status: "pending",
      currentPeriodEnd: new Date(NEXT_BILLING),
      cancelAtPeriodEnd: false,
      lastEventAt: EVENT_AT,
    });
  });

  it("pending sin next_billing_date conserva el fin de período actual", () => {
    const finActual = new Date("2026-12-20T12:00:00.000Z");

    const result = reduceMercadoPagoEvent(
      input({ snapshot: snapshot({ status: "pending", nextBillingDate: null }) }),
      paidState({ currentPeriodEnd: finActual }),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.currentPeriodEnd).toEqual(finActual);
  });

  it.each(["paused", "cancelled", "finished"])(
    "«%s» cierra la suscripción al fin del período y conserva el plan pago",
    (status) => {
      const result = reduceMercadoPagoEvent(
        input({ planName: "starter", snapshot: snapshot({ status }) }),
        paidState({ cancelAtPeriodEnd: false }),
        NOW,
        planIds()
      );

      expect(result.outcome).toBe("applied");
      expect(result.next).toEqual({
        provider: "mercadopago",
        externalId: PREAPPROVAL_ID,
        planName: "pro",
        status: "cancelled",
        currentPeriodEnd: new Date(NEXT_BILLING),
        cancelAtPeriodEnd: true,
        lastEventAt: EVENT_AT,
      });
    }
  );

  it("una cancelación sin next_billing_date conserva el fin de período actual", () => {
    const finActual = new Date("2026-12-20T12:00:00.000Z");

    const result = reduceMercadoPagoEvent(
      input({ snapshot: snapshot({ status: "cancelled", nextBillingDate: null }) }),
      paidState({ currentPeriodEnd: finActual }),
      NOW,
      planIds()
    );

    expect(result.outcome).toBe("applied");
    expect(result.next?.currentPeriodEnd).toEqual(finActual);
    expect(result.next?.cancelAtPeriodEnd).toBe(true);
  });

  it("un status desconocido se ignora", () => {
    for (const status of ["in_process", "rejected", "", "Authorized"]) {
      const result = reduceMercadoPagoEvent(
        input({ snapshot: snapshot({ status }) }),
        paidState(),
        NOW,
        planIds()
      );

      expect(result).toEqual({ outcome: "ignored" });
    }
  });
});

describe("reduceMercadoPagoEvent: resolución de plan", () => {
  it("queda unresolved si no hay ningún nombre de plan", () => {
    const result = reduceMercadoPagoEvent(
      input({ planName: null }),
      state(),
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "unresolved" });
    expect(result.next).toBeUndefined();
  });

  it("queda unresolved si el plan no existe en la base", () => {
    const result = reduceMercadoPagoEvent(
      input({ planName: "plan_que_no_existe" }),
      state(),
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "unresolved" });
    expect(result.next).toBeUndefined();
  });

  it("nunca degrada: una cancelación con plan desconocido no devuelve next", () => {
    const result = reduceMercadoPagoEvent(
      input({ planName: null, snapshot: snapshot({ status: "cancelled" }) }),
      paidState(),
      NOW,
      () => null
    );

    expect(result).toEqual({ outcome: "unresolved" });
    expect(result.next).toBeUndefined();
  });
});

describe("reduceMercadoPagoEvent: no-op", () => {
  it("no devuelve next si el estado resultante ya es el actual", () => {
    const current = paidState({ lastEventAt: NOW });

    const result = reduceMercadoPagoEvent(
      input({ timestamp: null }),
      current,
      NOW,
      planIds()
    );

    expect(result).toEqual({ outcome: "ignored" });
    expect(result.next).toBeUndefined();
  });

  it("un evento repetido se descarta como stale antes de llegar al no-op", () => {
    const current = paidState({ lastEventAt: EVENT_AT });

    const result = reduceMercadoPagoEvent(input(), current, NOW, planIds());

    expect(result).toEqual({ outcome: "stale" });
  });
});

describe("reduceMercadoPagoEvent: pureza", () => {
  it("no muta el estado actual ni la entrada", () => {
    const current = paidState({ lastEventAt: EARLIER });
    const entry = input({ planName: "starter" });
    const currentAntes = structuredClone(current);
    const entryAntes = structuredClone(entry);

    reduceMercadoPagoEvent(entry, current, NOW, planIds());

    expect(current).toEqual(currentAntes);
    expect(entry).toEqual(entryAntes);
  });

  it("no devuelve planId: next sólo lleva campos de CurrentState", () => {
    const result = reduceMercadoPagoEvent(input(), state(), NOW, planIds());

    expect(Object.keys(result.next ?? {}).sort()).toEqual([
      "cancelAtPeriodEnd",
      "currentPeriodEnd",
      "externalId",
      "lastEventAt",
      "planName",
      "provider",
      "status",
    ]);
    expect(result.next).not.toHaveProperty("planId");
  });
});
