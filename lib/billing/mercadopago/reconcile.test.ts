import { describe, expect, it } from "vitest";

import type { CurrentState } from "@/lib/billing/dodo/events";
import type {
  ObservedSubscription,
  SubscriptionStore,
  SubscriptionWrite,
  SubscriptionWriteResult,
} from "@/lib/billing/dodo/provision";
import { MERCADOPAGO_PROVIDER } from "@/lib/billing/mercadopago/events";
import { reconcileMercadoPagoPreapproval } from "@/lib/billing/mercadopago/reconcile";

/**
 * Reconciliación al volver del checkout: Mercado Pago **no entrega webhooks**
 * en esta app, así que el estado del preapproval se pregunta por API cuando el
 * comprador vuelve del checkout.
 *
 * Todo se ejercita contra un `fetch` falso inyectado y un `SubscriptionStore`
 * escrito a mano: ningún test toca la red, prisma ni la hora real. Lo que se
 * observa es el resultado devuelto, cuántas veces se llamó a MP y si se
 * intentó escribir en la suscripción.
 */

const NOW = new Date("2026-12-11T12:00:00.000Z");
const LATER = new Date("2026-12-10T12:00:00.000Z");
const NEXT_BILLING = "2027-01-11T12:00:00.000Z";
const PREAPPROVAL_ID = "2c4f9e1a7b3d4c5e6f708192";
const TOKEN = "APP_USR-1234567890123456-120414-abc123def456-987654321";

/** Respuesta de MP (`GET /preapproval/{id}`, misma forma que la de creación). */
function preapprovalBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: PREAPPROVAL_ID,
    status: "authorized",
    external_reference: "user_1",
    reason: "Starter",
    preapproval_plan_id: "2c4f9e1a7b3d4c5e6f708199",
    auto_recurring: {
      transaction_amount: 12600,
      currency_id: "COP",
      frequency: 1,
      frequency_type: "months",
    },
    next_billing_date: NEXT_BILLING,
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

interface RecordedFetch {
  fetchImpl: typeof fetch;
  calls: string[];
}

/** `fetch` falso que registra las URLs pedidas y responde lo que diga el test. */
function recordFetch(
  respond: () => Promise<Response> | Response
): RecordedFetch {
  const calls: string[] = [];

  const fetchImpl: typeof fetch = async (input) => {
    calls.push(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );

    return respond();
  };

  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("reconcileMercadoPagoPreapproval: se saltea", () => {
  it("no consulta MP para una suscripción de otra pasarela", async () => {
    const store = new MemoryStore({
      user_1: state({ provider: "dodo", externalId: "sub_123" }),
    });
    const mp = recordFetch(() => jsonResponse(preapprovalBody()));

    const result = await reconcileMercadoPagoPreapproval({
      externalId: PREAPPROVAL_ID,
      provider: "dodo",
      userId: "user_1",
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "skipped", reason: "not_mercadopago" });
    expect(mp.calls).toHaveLength(0);
    expect(store.observedWrites).toHaveLength(0);
  });

  it("no consulta MP sin `externalId` guardado", async () => {
    for (const externalId of [null, "", "   "]) {
      const store = new MemoryStore({
        user_1: state({ provider: MERCADOPAGO_PROVIDER }),
      });
      const mp = recordFetch(() => jsonResponse(preapprovalBody()));

      const result = await reconcileMercadoPagoPreapproval({
        externalId,
        provider: MERCADOPAGO_PROVIDER,
        userId: "user_1",
        store,
        accessToken: TOKEN,
        fetchImpl: mp.fetchImpl,
        now: NOW,
      });

      expect(result).toEqual({ status: "skipped", reason: "missing_external_id" });
      expect(mp.calls).toHaveLength(0);
      expect(store.observedWrites).toHaveLength(0);
    }
  });
});

describe("reconcileMercadoPagoPreapproval: MP no responde", () => {
  it("informa el motivo del fallo y no escribe nada", async () => {
    const cases: Array<{
      reason: string;
      respond: () => Promise<Response> | Response;
    }> = [
      {
        reason: "network_error",
        respond: () => {
          throw new TypeError("fetch failed");
        },
      },
      { reason: "not_found", respond: () => jsonResponse({}, 404) },
      { reason: "unauthorized", respond: () => jsonResponse({}, 401) },
      { reason: "invalid_response", respond: () => jsonResponse("basura") },
    ];

    for (const testCase of cases) {
      const store = new MemoryStore();
      const mp = recordFetch(testCase.respond);

      const result = await reconcileMercadoPagoPreapproval({
        externalId: PREAPPROVAL_ID,
        provider: MERCADOPAGO_PROVIDER,
        userId: "user_1",
        store,
        accessToken: TOKEN,
        fetchImpl: mp.fetchImpl,
        now: NOW,
      });

      expect(result).toEqual({ status: "unavailable", reason: testCase.reason });
      expect(mp.calls).toHaveLength(1);
      expect(store.observedWrites).toHaveLength(0);
      expect(store.subscriptions.has("user_1")).toBe(false);
    }
  });
});

describe("reconcileMercadoPagoPreapproval: snapshot autorizado", () => {
  it("aplica el plan y guarda proveedor, preapproval y fin de período", async () => {
    const store = new MemoryStore();
    const mp = recordFetch(() => jsonResponse(preapprovalBody()));

    const result = await reconcileMercadoPagoPreapproval({
      externalId: PREAPPROVAL_ID,
      provider: MERCADOPAGO_PROVIDER,
      userId: "user_1",
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "applied" });
    expect(mp.calls).toHaveLength(1);
    expect(mp.calls[0]).toContain(`/preapproval/${PREAPPROVAL_ID}`);
    expect(store.observedWrites).toHaveLength(1);

    const subscription = store.subscriptions.get("user_1");

    expect(subscription?.provider).toBe(MERCADOPAGO_PROVIDER);
    expect(subscription?.externalId).toBe(PREAPPROVAL_ID);
    expect(subscription?.planName).toBe("starter");
    expect(subscription?.status).toBe("active");
    expect(subscription?.currentPeriodEnd).toEqual(new Date(NEXT_BILLING));
    expect(subscription?.cancelAtPeriodEnd).toBe(false);
    expect(subscription?.lastEventAt).toEqual(NOW);
  });
});

describe("reconcileMercadoPagoPreapproval: sin cambios", () => {
  it("aplica un preapproval pendiente una vez y no lo reescribe al volver a mirarlo", async () => {
    // El reducer siempre corre `lastEventAt` a `now`, así que un `pending` no
    // puede ser un mismo-estado: la idempotencia se prueba mirando dos veces el
    // mismo instante, que es cuando no hay nada nuevo que guardar.
    const store = new MemoryStore({
      user_1: state({
        provider: MERCADOPAGO_PROVIDER,
        externalId: PREAPPROVAL_ID,
        planName: "starter",
        status: "pending",
        currentPeriodEnd: new Date(NEXT_BILLING),
        lastEventAt: LATER,
      }),
    });
    const mp = recordFetch(() =>
      jsonResponse(preapprovalBody({ status: "pending" }))
    );
    const deps = {
      externalId: PREAPPROVAL_ID,
      provider: MERCADOPAGO_PROVIDER,
      userId: "user_1",
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    };

    const first = await reconcileMercadoPagoPreapproval(deps);

    expect(first).toEqual({ status: "applied" });
    expect(store.observedWrites).toHaveLength(1);
    expect(store.subscriptions.get("user_1")?.status).toBe("pending");
    expect(store.subscriptions.get("user_1")?.planName).toBe("starter");
    expect(store.subscriptions.get("user_1")?.lastEventAt).toEqual(NOW);

    const second = await reconcileMercadoPagoPreapproval(deps);

    expect(second).toEqual({ status: "no_change", reason: "stale" });
    expect(mp.calls).toHaveLength(2);
    expect(store.observedWrites).toHaveLength(1);
    expect(store.subscriptions.get("user_1")?.lastEventAt).toEqual(NOW);
  });

  it("descarta un snapshot que no es más nuevo que el aplicado, sin escribir", async () => {
    const store = new MemoryStore({
      user_1: state({
        provider: MERCADOPAGO_PROVIDER,
        externalId: PREAPPROVAL_ID,
        planName: "pro",
        status: "active",
        currentPeriodEnd: new Date(NEXT_BILLING),
        lastEventAt: NOW,
      }),
    });
    const mp = recordFetch(() => jsonResponse(preapprovalBody()));

    const result = await reconcileMercadoPagoPreapproval({
      externalId: PREAPPROVAL_ID,
      provider: MERCADOPAGO_PROVIDER,
      userId: "user_1",
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "no_change", reason: "stale" });
    expect(store.observedWrites).toHaveLength(0);
    expect(store.subscriptions.get("user_1")?.planName).toBe("pro");
    expect(store.subscriptions.get("user_1")?.lastEventAt).toEqual(NOW);
  });
});
