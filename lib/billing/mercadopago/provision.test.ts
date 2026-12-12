import { describe, expect, it } from "vitest";

import type { CurrentState } from "@/lib/billing/dodo/events";
import {
  applyEventToStore,
  CONFLICT_REASON,
  isWriteConflict,
} from "@/lib/billing/dodo/provision";
import type {
  EventInput,
  ObservedSubscription,
  SubscriptionStore,
  SubscriptionWrite,
  SubscriptionWriteResult,
} from "@/lib/billing/dodo/provision";
import type { PreapprovalSnapshot } from "@/lib/billing/mercadopago/client";
import { MERCADOPAGO_PROVIDER } from "@/lib/billing/mercadopago/events";
import {
  mercadoPagoProvider,
  mercadoPagoStrategy,
} from "@/lib/billing/mercadopago/provision";

/**
 * Adaptador de Mercado Pago: el payload de la cola es el snapshot **releído por
 * API** (más la fecha del evento), nunca el body del webhook.
 *
 * Todo se ejercita contra un `SubscriptionStore` escrito a mano: ningún test
 * toca prisma, la red ni la hora real.
 */

const NOW = new Date("2026-12-04T12:00:00.000Z");
const EVENT_DATE = "2026-12-04T11:00:00.000Z";
const NEXT_BILLING = "2027-01-04T12:00:00.000Z";
const PREAPPROVAL_ID = "2c4f9e1a7b3d4c5e6f708192";

function snapshot(overrides: Partial<PreapprovalSnapshot> = {}): PreapprovalSnapshot {
  return {
    id: PREAPPROVAL_ID,
    status: "authorized",
    externalReference: "user_1",
    // Etiqueta real del checkout: el plan sale del monto y la moneda, no de acá.
    reason: "IronKey Starter - $2.99 USD/month",
    preapprovalPlanId: "2c4f9e1a7b3d4c5e6f708199",
    transactionAmount: 12600,
    currencyId: "COP",
    frequency: 1,
    frequencyType: "months",
    nextBillingDate: NEXT_BILLING,
    ...overrides,
  };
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

/** Store en memoria: nunca toca una base de datos. */
class MemoryStore implements SubscriptionStore {
  readonly subscriptions = new Map<string, CurrentState>();
  readonly writes: Array<{ userId: string; data: SubscriptionWrite }> = [];
  /** Todo intento de escritura, incluso los que terminan en conflicto. */
  readonly observedWrites: Array<{
    userId: string;
    data: SubscriptionWrite;
    observed: ObservedSubscription;
  }> = [];
  readonly plans = new Map<string, string>([
    ["free", "plan_free"],
    ["starter", "plan_starter"],
    ["pro", "plan_pro"],
  ]);
  /** Un conflicto simulado: devuelve `applied: false` sin escribir nada. */
  writeResult: SubscriptionWriteResult = { applied: true };

  constructor(initial: Record<string, CurrentState> = {}) {
    for (const [userId, subscription] of Object.entries(initial)) {
      this.subscriptions.set(userId, subscription);
    }
  }

  async findSubscription(userId: string): Promise<CurrentState | null> {
    return this.subscriptions.get(userId) ?? null;
  }

  async planIdByName(name: string): Promise<string | null> {
    return this.plans.get(name) ?? null;
  }

  async freePlanId(): Promise<string | null> {
    return this.plans.get("free") ?? null;
  }

  async upsertFromWebhook(
    userId: string,
    data: SubscriptionWrite,
    observed: ObservedSubscription
  ): Promise<SubscriptionWriteResult> {
    this.observedWrites.push({ userId, data, observed });

    if (!this.writeResult.applied) {
      return this.writeResult;
    }

    this.writes.push({ userId, data });
    const planName =
      [...this.plans.entries()].find(([, id]) => id === data.planId)?.[0] ?? null;

    this.subscriptions.set(userId, {
      provider: data.provider,
      externalId: data.externalId,
      planName,
      status: data.status,
      currentPeriodEnd: data.currentPeriodEnd,
      cancelAtPeriodEnd: data.cancelAtPeriodEnd,
      lastEventAt: data.lastEventAt,
    });

    return { applied: true };
  }

  async reconcileExpired(): Promise<number> {
    return 0;
  }
}

/** Evento tal como lo arma el drenaje con el payload de MP en la fila. */
function mpInput(payload: unknown, userId = "user_1"): EventInput {
  return {
    eventType: "subscription_preapproval",
    timestamp: EVENT_DATE,
    userId,
    payload: {
      type: "subscription_preapproval",
      data: payload === null ? null : (payload as Record<string, unknown>),
    },
  };
}

/** Payload de la cola: el snapshot releído por API. */
function queuePayload(snapshotValue: unknown): Record<string, unknown> {
  return { snapshot: snapshotValue, eventDate: EVENT_DATE };
}

describe("mercadoPagoStrategy: autorización", () => {
  it("otorga el plan del snapshot y registra proveedor, id y fin de período", async () => {
    const store = new MemoryStore();

    const result = await applyEventToStore(
      mpInput(queuePayload(snapshot())),
      store,
      NOW,
      { strategy: mercadoPagoStrategy }
    );

    expect(result).toEqual({ outcome: "applied" });
    expect(store.writes).toHaveLength(1);

    const write = store.writes[0].data;

    expect(write.planId).toBe("plan_starter");
    expect(write.planName).toBe("starter");
    expect(write.status).toBe("active");
    expect(write.provider).toBe(MERCADOPAGO_PROVIDER);
    expect(write.externalId).toBe(PREAPPROVAL_ID);
    expect(write.currentPeriodEnd).toEqual(new Date(NEXT_BILLING));
    expect(write.cancelAtPeriodEnd).toBe(false);
    expect(write.lastEventAt).toEqual(new Date(EVENT_DATE));
  });

  it("resuelve el plan por monto y moneda, nunca por `reason`", () => {
    expect(mercadoPagoStrategy.planNameFromPayload(queuePayload(snapshot()))).toBe(
      "starter"
    );
    expect(
      mercadoPagoStrategy.planNameFromPayload(
        queuePayload(snapshot({ transactionAmount: 41960 }))
      )
    ).toBe("pro");
    // Aunque `reason` diga el nombre del plan, no se mira: el monto manda.
    expect(
      mercadoPagoStrategy.planNameFromPayload(
        queuePayload(snapshot({ reason: "Pro+" }))
      )
    ).toBe("starter");
    expect(
      mercadoPagoStrategy.planNameFromPayload(
        queuePayload(snapshot({ currencyId: "USD" }))
      )
    ).toBeNull();
    expect(
      mercadoPagoStrategy.planNameFromPayload(
        queuePayload(snapshot({ transactionAmount: 19900 }))
      )
    ).toBeNull();
    expect(
      mercadoPagoStrategy.planNameFromPayload(
        queuePayload(snapshot({ transactionAmount: null }))
      )
    ).toBeNull();
    expect(mercadoPagoStrategy.planNameFromPayload(queuePayload(null))).toBeNull();
    expect(mercadoPagoStrategy.planNameFromPayload(null)).toBeNull();
  });

  it("aplica el plan starter con un snapshot `authorized` de 12600 COP", async () => {
    const store = new MemoryStore();

    const result = await applyEventToStore(
      mpInput(
        queuePayload(
          snapshot({ status: "authorized", transactionAmount: 12600, currencyId: "COP" })
        )
      ),
      store,
      NOW,
      { strategy: mercadoPagoStrategy }
    );

    expect(result).toEqual({ outcome: "applied" });
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0].data.planId).toBe("plan_starter");
    expect(store.writes[0].data.planName).toBe("starter");
    expect(store.writes[0].data.status).toBe("active");
  });
});

describe("mercadoPagoStrategy: sin escritura", () => {
  it("descarta un payload que no es un objeto, sin escribir", async () => {
    const store = new MemoryStore();

    const result = await mercadoPagoProvider.apply(
      {
        userId: "user_1",
        eventType: "subscription_preapproval",
        timestamp: EVENT_DATE,
        payload: "no-es-un-objeto",
      },
      store,
      NOW
    );

    expect(result).toEqual({ outcome: "ignored" });
    expect(store.observedWrites).toHaveLength(0);
    expect(store.subscriptions.has("user_1")).toBe(false);
  });

  it("descarta un snapshot sin `id` o sin `status`, sin escribir", async () => {
    const store = new MemoryStore();

    const result = await applyEventToStore(
      mpInput(queuePayload({ status: "authorized", reason: "starter" })),
      store,
      NOW,
      { strategy: mercadoPagoStrategy }
    );

    expect(result).toEqual({ outcome: "ignored" });
    expect(store.observedWrites).toHaveLength(0);
    expect(store.subscriptions.has("user_1")).toBe(false);
  });

  it("no resuelve un plan que la base no conoce y no degrada el plan actual", async () => {
    const store = new MemoryStore({ user_1: state({ planName: "pro", status: "active" }) });
    // El monto mapea a `starter`, pero ese plan no existe en la base.
    store.plans.delete("starter");

    const result = await applyEventToStore(
      mpInput(queuePayload(snapshot())),
      store,
      NOW,
      { strategy: mercadoPagoStrategy }
    );

    expect(result).toEqual({ outcome: "unresolved" });
    expect(store.observedWrites).toHaveLength(0);
    expect(store.subscriptions.get("user_1")?.planName).toBe("pro");
  });

  it("aplica el snapshot de otro preapproval del mismo usuario: la identidad es `external_reference`", async () => {
    // La identidad de MP es `external_reference` (el usuario), no el id del
    // preapproval: un usuario puede tener varios por checkouts repetidos. Si el
    // pago es del preapproval que la API reporta como autorizado, este evento
    // sí se aplica aunque la fila guarde la pista de otro checkout.
    const store = new MemoryStore({
      user_1: state({
        provider: MERCADOPAGO_PROVIDER,
        externalId: "otro-preapproval",
        planName: "pro",
        status: "active",
        lastEventAt: new Date("2026-12-01T00:00:00.000Z"),
      }),
    });

    const result = await applyEventToStore(
      mpInput(queuePayload(snapshot())),
      store,
      NOW,
      { strategy: mercadoPagoStrategy }
    );

    expect(result).toEqual({ outcome: "applied" });
    expect(store.observedWrites).toHaveLength(1);

    const subscription = store.subscriptions.get("user_1");

    // Adopta el preapproval autorizado y el plan que dicta el snapshot.
    expect(subscription?.externalId).toBe(PREAPPROVAL_ID);
    expect(subscription?.planName).toBe("starter");
    expect(subscription?.status).toBe("active");
    expect(subscription?.lastEventAt).toEqual(new Date(EVENT_DATE));
  });

  it("informa el conflicto de escritura como `stale` con `conflict: true`", async () => {
    const store = new MemoryStore();
    store.writeResult = { applied: false, reason: CONFLICT_REASON };

    const result = await applyEventToStore(
      mpInput(queuePayload(snapshot())),
      store,
      NOW,
      { strategy: mercadoPagoStrategy }
    );

    expect(result).toEqual({
      outcome: "stale",
      reason: CONFLICT_REASON,
      conflict: true,
    });
    expect(isWriteConflict(result)).toBe(true);
    expect(store.writes).toHaveLength(0);
  });
});

describe("mercadoPagoProvider: contrato del adaptador", () => {
  it("se identifica con el provider que se guarda en `BillingWebhookEvent`", () => {
    expect(mercadoPagoProvider.name).toBe("mercadopago");
    expect(MERCADOPAGO_PROVIDER).toBe("mercadopago");
  });

  it("toma el usuario del `externalReference` del snapshot, recortado", () => {
    expect(
      mercadoPagoProvider.resolveUserId(queuePayload(snapshot({ externalReference: " user_1 " })))
    ).toBe("user_1");
  });

  it("no identifica usuario sin `externalReference`", () => {
    expect(mercadoPagoProvider.resolveUserId(queuePayload(snapshot({ externalReference: null })))).toBeNull();
    expect(mercadoPagoProvider.resolveUserId(queuePayload(snapshot({ externalReference: "   " })))).toBeNull();
    expect(mercadoPagoProvider.resolveUserId(queuePayload("basura"))).toBeNull();
    expect(mercadoPagoProvider.resolveUserId(null)).toBeNull();
  });

  it("toma la marca de tiempo del `eventDate` del payload, sólo si es un string usable", () => {
    expect(mercadoPagoProvider.timestampOf(queuePayload(snapshot()))).toBe(EVENT_DATE);
    expect(mercadoPagoProvider.timestampOf({ snapshot: snapshot(), eventDate: "   " })).toBeNull();
    expect(mercadoPagoProvider.timestampOf({ snapshot: snapshot(), eventDate: null })).toBeNull();
    expect(mercadoPagoProvider.timestampOf({ snapshot: snapshot() })).toBeNull();
    expect(mercadoPagoProvider.timestampOf("basura")).toBeNull();
  });

  it("aplica el snapshot a través de `applyEventToStore` con la estrategia de MP", async () => {
    const store = new MemoryStore();

    const result = await mercadoPagoProvider.apply(
      {
        userId: "user_1",
        eventType: "subscription_preapproval",
        timestamp: mercadoPagoProvider.timestampOf(queuePayload(snapshot())),
        payload: queuePayload(snapshot()),
      },
      store,
      NOW
    );

    expect(result).toEqual({ outcome: "applied" });
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0].data.provider).toBe(MERCADOPAGO_PROVIDER);
    expect(store.writes[0].data.externalId).toBe(PREAPPROVAL_ID);
    expect(store.writes[0].data.planId).toBe("plan_starter");
    expect(store.writes[0].data.currentPeriodEnd).toEqual(new Date(NEXT_BILLING));
  });
});
