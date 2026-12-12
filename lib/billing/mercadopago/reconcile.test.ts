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
 * en esta app, así que el estado de la suscripción se pregunta por API cuando
 * el comprador vuelve del checkout.
 *
 * La consulta es `GET /preapproval/search?external_reference=<userId>`: para MP
 * la identidad del dueño es `external_reference`, no el id del preapproval. Un
 * usuario puede tener varios preapprovals (checkouts repetidos) y el que manda
 * es el que la API reporta como autorizado; el `externalId` guardado es sólo
 * una pista.
 *
 * Todo se ejercita contra un `fetch` falso inyectado y un `SubscriptionStore`
 * escrito a mano: ningún test toca la red, prisma ni la hora real. Lo que se
 * observa es el resultado devuelto, cuántas veces se llamó a MP, qué se pidió y
 * si se intentó escribir en la suscripción.
 */

const NOW = new Date("2026-12-11T12:00:00.000Z");
const EARLIER = new Date("2026-12-10T12:00:00.000Z");
const NEXT_BILLING = "2027-01-11T12:00:00.000Z";
const PREAPPROVAL_ID = "2c4f9e1a7b3d4c5e6f708192";
const ABANDONED_ID = "9f1a2b3c4d5e6f708192a3b4";
const USER_ID = "user_1";
const TOKEN = "APP_USR-1234567890123456-120414-abc123def456-987654321";

/** Un preapproval tal como lo devuelve MP (`results[]` de la búsqueda). */
function preapprovalBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: PREAPPROVAL_ID,
    status: "authorized",
    external_reference: USER_ID,
    reason: "IronKey Starter - $2.99 USD/month",
    preapproval_plan_id: "2c4f9e1a7b3d4c5e6f708199",
    auto_recurring: {
      transaction_amount: 12600,
      currency_id: "COP",
      frequency: 1,
      frequency_type: "months",
    },
    next_billing_date: NEXT_BILLING,
    date_created: "2026-12-09T12:00:00.000Z",
    ...overrides,
  };
}

/** Respuesta completa de `GET /preapproval/search`. */
function searchBody(
  results: unknown[]
): Record<string, unknown> {
  return {
    paging: { total: results.length, limit: 10, offset: 0 },
    results,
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

/** Fila `pending` con la pista del checkout abandonado, como queda en la base. */
function pendingRow(overrides: Partial<CurrentState> = {}): CurrentState {
  return state({
    provider: MERCADOPAGO_PROVIDER,
    externalId: ABANDONED_ID,
    planName: "free",
    status: "pending",
    lastEventAt: EARLIER,
    ...overrides,
  });
}

describe("reconcileMercadoPagoPreapproval: se saltea", () => {
  it("no consulta MP para una suscripción de otra pasarela", async () => {
    const store = new MemoryStore({
      user_1: state({ provider: "dodo", externalId: "sub_123" }),
    });
    const mp = recordFetch(() => jsonResponse(searchBody([preapprovalBody()])));

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: "dodo",
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "skipped", reason: "not_mercadopago" });
    expect(mp.calls).toHaveLength(0);
    expect(store.observedWrites).toHaveLength(0);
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
      { reason: "unauthorized", respond: () => jsonResponse({}, 401) },
      { reason: "http_error", respond: () => jsonResponse({}, 500) },
      { reason: "http_error", respond: () => jsonResponse({}, 429) },
      { reason: "invalid_response", respond: () => jsonResponse("basura") },
      { reason: "invalid_response", respond: () => jsonResponse({ paging: {} }) },
    ];

    for (const testCase of cases) {
      const store = new MemoryStore({ user_1: pendingRow() });
      const mp = recordFetch(testCase.respond);

      const result = await reconcileMercadoPagoPreapproval({
        userId: USER_ID,
        provider: MERCADOPAGO_PROVIDER,
        store,
        accessToken: TOKEN,
        fetchImpl: mp.fetchImpl,
        now: NOW,
      });

      expect(result).toEqual({ status: "unavailable", reason: testCase.reason });
      expect(mp.calls).toHaveLength(1);
      expect(store.observedWrites).toHaveLength(0);
      expect(store.subscriptions.get(USER_ID)).toEqual(pendingRow());
    }
  });
});

describe("reconcileMercadoPagoPreapproval: elección del preapproval", () => {
  it("aplica el autorizado aunque la fila apunte al checkout abandonado (H1)", async () => {
    // El usuario abrió el checkout dos veces y pagó el primero. El segundo
    // (abandonado) es el más nuevo y es el que quedó en `externalId`.
    const store = new MemoryStore({ user_1: pendingRow() });
    const mp = recordFetch(() =>
      jsonResponse(
        searchBody([
          preapprovalBody({
            id: ABANDONED_ID,
            status: "pending",
            date_created: "2026-12-10T12:00:00.000Z",
          }),
          preapprovalBody({
            id: PREAPPROVAL_ID,
            status: "authorized",
            date_created: "2026-12-09T12:00:00.000Z",
          }),
        ])
      )
    );

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "applied" });
    expect(mp.calls).toHaveLength(1);
    expect(mp.calls[0]).toContain("/preapproval/search");
    expect(mp.calls[0]).toContain(`external_reference=${USER_ID}`);
    expect(store.observedWrites).toHaveLength(1);

    const subscription = store.subscriptions.get(USER_ID);

    expect(subscription?.provider).toBe(MERCADOPAGO_PROVIDER);
    expect(subscription?.externalId).toBe(PREAPPROVAL_ID);
    expect(subscription?.planName).toBe("starter");
    expect(subscription?.status).toBe("active");
    expect(subscription?.currentPeriodEnd).toEqual(new Date(NEXT_BILLING));
    expect(subscription?.cancelAtPeriodEnd).toBe(false);
    expect(subscription?.lastEventAt).toEqual(NOW);
  });

  it("prefiere el autorizado aunque haya pendings más nuevos", async () => {
    const store = new MemoryStore({ user_1: pendingRow() });
    const mp = recordFetch(() =>
      jsonResponse(
        searchBody([
          preapprovalBody({
            id: "pending_nuevo_1",
            status: "pending",
            date_created: "2026-12-11T09:00:00.000Z",
          }),
          preapprovalBody({
            id: PREAPPROVAL_ID,
            status: "authorized",
            date_created: "2026-12-09T12:00:00.000Z",
          }),
          preapprovalBody({
            id: "pending_nuevo_2",
            status: "pending",
            date_created: "2026-12-11T10:00:00.000Z",
          }),
        ])
      )
    );

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "applied" });
    expect(store.subscriptions.get(USER_ID)?.externalId).toBe(PREAPPROVAL_ID);
    expect(store.subscriptions.get(USER_ID)?.status).toBe("active");
    expect(store.subscriptions.get(USER_ID)?.planName).toBe("starter");
  });

  it("con sólo pendings aplica el más reciente y no otorga el plan", async () => {
    const store = new MemoryStore({ user_1: pendingRow() });
    const mp = recordFetch(() =>
      jsonResponse(
        searchBody([
          preapprovalBody({
            id: PREAPPROVAL_ID,
            status: "pending",
            next_billing_date: null,
            date_created: "2026-12-09T12:00:00.000Z",
          }),
          preapprovalBody({
            id: ABANDONED_ID,
            status: "pending",
            next_billing_date: null,
            date_created: "2026-12-10T12:00:00.000Z",
          }),
        ])
      )
    );

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "applied" });
    expect(store.subscriptions.get(USER_ID)?.externalId).toBe(ABANDONED_ID);
    expect(store.subscriptions.get(USER_ID)?.status).toBe("pending");
    expect(store.subscriptions.get(USER_ID)?.planName).toBe("free");
  });

  it("no escribe nada si MP no devuelve ningún preapproval", async () => {
    const store = new MemoryStore({ user_1: pendingRow() });
    const mp = recordFetch(() => jsonResponse(searchBody([])));

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "no_change", reason: "no_preapprovals" });
    expect(mp.calls).toHaveLength(1);
    expect(store.observedWrites).toHaveLength(0);
    expect(store.subscriptions.get(USER_ID)).toEqual(pendingRow());
  });

  it("descarta los resultados que no son un preapproval", async () => {
    const store = new MemoryStore({ user_1: pendingRow() });
    const mp = recordFetch(() =>
      jsonResponse(
        searchBody([
          null,
          "basura",
          { status: "authorized" },
          preapprovalBody({ id: PREAPPROVAL_ID, status: "authorized" }),
        ])
      )
    );

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "applied" });
    expect(store.subscriptions.get(USER_ID)?.externalId).toBe(PREAPPROVAL_ID);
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
        lastEventAt: EARLIER,
      }),
    });
    const mp = recordFetch(() =>
      jsonResponse(searchBody([preapprovalBody({ status: "pending" })]))
    );
    const deps = {
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    };

    const first = await reconcileMercadoPagoPreapproval(deps);

    expect(first).toEqual({ status: "applied" });
    expect(store.observedWrites).toHaveLength(1);
    expect(store.subscriptions.get(USER_ID)?.status).toBe("pending");
    expect(store.subscriptions.get(USER_ID)?.planName).toBe("starter");
    expect(store.subscriptions.get(USER_ID)?.lastEventAt).toEqual(NOW);

    const second = await reconcileMercadoPagoPreapproval(deps);

    expect(second).toEqual({ status: "no_change", reason: "stale" });
    expect(mp.calls).toHaveLength(2);
    expect(store.observedWrites).toHaveLength(1);
    expect(store.subscriptions.get(USER_ID)?.lastEventAt).toEqual(NOW);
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
    const mp = recordFetch(() =>
      jsonResponse(searchBody([preapprovalBody({ status: "authorized" })]))
    );

    const result = await reconcileMercadoPagoPreapproval({
      userId: USER_ID,
      provider: MERCADOPAGO_PROVIDER,
      store,
      accessToken: TOKEN,
      fetchImpl: mp.fetchImpl,
      now: NOW,
    });

    expect(result).toEqual({ status: "no_change", reason: "stale" });
    expect(store.observedWrites).toHaveLength(0);
    expect(store.subscriptions.get(USER_ID)?.planName).toBe("pro");
    expect(store.subscriptions.get(USER_ID)?.lastEventAt).toEqual(NOW);
  });
});
