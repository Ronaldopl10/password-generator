import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { MercadoPagoConfig } from "@/lib/billing/mercadopago/env";
import { buildManifest } from "@/lib/billing/mercadopago/signature";
import {
  decideMercadoPagoWebhook,
  type MercadoPagoWebhookDeps,
  type MercadoPagoWebhookRequest,
} from "@/lib/billing/mercadopago/webhook";

/**
 * Decisión del webhook de Mercado Pago, de punta a punta pero sin I/O.
 *
 * El orden que se observa acá es el contrato (S3): cuerpo crudo → firma →
 * re-fetch del preapproval → decisión. Nada del body se usa como verdad, sólo
 * como identificación (`data.id`, `type`, `id`, `date_created`); el estado de la
 * suscripción sale **siempre** de la respuesta de la API, que se inyecta con un
 * `fetch` falso. Ningún test toca la red, la base ni `process.env`.
 */

const SECRET = "clave-secreta-de-prueba";
const TOKEN = "TEST-1234567890123456-120414-abc123def456-987654321";
const REQUEST_ID = "8d5e6a1c-1f5f-4f0e-9f3a-1a2b3c4d5e6f";
const DATA_ID = "2c4f9e1a7b3d4c5e6f708192";
const TS = "1704908010";
const EVENT_DATE = "2026-12-04T12:00:00.000-04:00";

const CONFIG: MercadoPagoConfig = {
  accessToken: TOKEN,
  webhookSecret: SECRET,
  environment: "test",
};

/** Respuesta de `GET /preapproval/{id}`: la única fuente de verdad del estado. */
const PREAPPROVAL_BODY = {
  id: DATA_ID,
  status: "authorized",
  external_reference: "user_123",
  reason: "starter",
  preapproval_plan_id: "2c4f9e1a7b3d4c5e6f708199",
  auto_recurring: {
    transaction_amount: 19900,
    currency_id: "COP",
    frequency: 1,
    frequency_type: "months",
  },
  next_billing_date: EVENT_DATE,
};

/** El mismo preapproval ya pasado a camelCase, tal como queda en la fila. */
const SNAPSHOT = {
  id: DATA_ID,
  status: "authorized",
  externalReference: "user_123",
  reason: "starter",
  preapprovalPlanId: "2c4f9e1a7b3d4c5e6f708199",
  transactionAmount: 19900,
  currencyId: "COP",
  frequency: 1,
  frequencyType: "months",
  nextBillingDate: EVENT_DATE,
};

function hmac(manifest: string, secret: string = SECRET): string {
  return createHmac("sha256", secret).update(manifest).digest("hex");
}

function signatureFor(
  dataId: string = DATA_ID,
  requestId: string = REQUEST_ID,
  ts: string = TS,
  secret: string = SECRET
): string {
  return `ts=${ts},v1=${hmac(buildManifest(dataId, requestId, ts), secret)}`;
}

/** Cuerpo de notificación de MP; las claves con `undefined` no se serializan. */
function body(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "evt-1",
    type: "subscription_preapproval",
    date_created: EVENT_DATE,
    data: { id: DATA_ID },
    ...overrides,
  });
}

function request(
  overrides: Partial<MercadoPagoWebhookRequest> = {}
): MercadoPagoWebhookRequest {
  return {
    rawBody: body(),
    signatureHeader: signatureFor(),
    requestId: REQUEST_ID,
    queryDataId: null,
    ...overrides,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface RecordedFetch {
  fetchImpl: typeof fetch;
  urls: string[];
}

/** `fetch` falso: registra las URLs pedidas y responde lo que diga el test. */
function recordFetch(
  respond: (url: string) => Promise<Response> | Response
): RecordedFetch {
  const urls: string[] = [];

  const fetchImpl: typeof fetch = async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    urls.push(url);

    return respond(url);
  };

  return { fetchImpl, urls };
}

/** Dependencias con el `fetch` falso pedido (o uno que devuelve un authorized). */
function deps(
  overrides: Partial<MercadoPagoWebhookDeps> = {}
): MercadoPagoWebhookDeps {
  return {
    config: CONFIG,
    enforce: false,
    fetchImpl: recordFetch(() => jsonResponse(PREAPPROVAL_BODY)).fetchImpl,
    ...overrides,
  };
}

describe("decideMercadoPagoWebhook: aceptar", () => {
  it("acepta un evento firmado y aplica el snapshot releído por API", async () => {
    const recording = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    const decision = await decideMercadoPagoWebhook(
      // Sin `data.id` en el query: el id sale del cuerpo, nunca del `reason` del
      // body (que ni se mira).
      request({
        rawBody: body({ reason: "plan-inventado-por-el-atacante" }),
      }),
      deps({ fetchImpl: recording.fetchImpl })
    );

    expect(decision).toEqual({
      action: "accept",
      status: 200,
      row: {
        webhookId: "evt-1",
        eventType: "subscription_preapproval",
        payload: { snapshot: SNAPSHOT, eventDate: EVENT_DATE },
      },
    });
    // Una sola lectura a MP, del recurso que nombró el request.
    expect(recording.urls).toHaveLength(1);
    expect(recording.urls[0]).toContain(DATA_ID);
  });

  it("prefiere el data.id del query string sobre el del cuerpo", async () => {
    const recording = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    const decision = await decideMercadoPagoWebhook(
      request({
        queryDataId: DATA_ID,
        // Un cuerpo con otro id no puede desviar la lectura.
        rawBody: body({ data: { id: "9999999999" } }),
      }),
      deps({ fetchImpl: recording.fetchImpl })
    );

    expect(decision.action).toBe("accept");
    expect(recording.urls[0]).toContain(DATA_ID);
    expect(recording.urls[0]).not.toContain("9999999999");
  });

  it("usa el data.id del cuerpo cuando el query viene vacío", async () => {
    const recording = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    const decision = await decideMercadoPagoWebhook(
      request({ queryDataId: "   " }),
      deps({ fetchImpl: recording.fetchImpl })
    );

    expect(decision.action).toBe("accept");
    expect(recording.urls[0]).toContain(DATA_ID);
  });

  it("cae a subscription_preapproval cuando el cuerpo no trae type", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: body({ type: undefined }) }),
      deps()
    );

    expect(decision.action).toBe("accept");
    expect(decision.action === "accept" ? decision.row.eventType : null).toBe(
      "subscription_preapproval"
    );
  });

  it("arma un webhookId compuesto cuando el cuerpo no trae id", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: body({ id: undefined, type: "preapproval" }) }),
      deps()
    );

    expect(decision.action).toBe("accept");
    expect(decision.action === "accept" ? decision.row.webhookId : null).toBe(
      `preapproval:${DATA_ID}:${REQUEST_ID}`
    );
  });

  it("deja eventDate en null cuando el cuerpo no trae date_created", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: body({ date_created: undefined }) }),
      deps()
    );

    expect(decision.action).toBe("accept");

    if (decision.action !== "accept") {
      throw new Error("el evento firmado debía aceptarse");
    }

    expect(decision.row.payload).toEqual({ snapshot: SNAPSHOT, eventDate: null });
  });
});

describe("decideMercadoPagoWebhook: modo sombra", () => {
  it("cuarentena una firma inválida sin consultar a MP ni aceptar", async () => {
    const recording = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    const decision = await decideMercadoPagoWebhook(
      request({ signatureHeader: signatureFor(DATA_ID, REQUEST_ID, TS, "otro-secreto") }),
      deps({ fetchImpl: recording.fetchImpl })
    );

    expect(decision).toEqual({
      action: "quarantine",
      status: 200,
      reason: "mismatch",
      row: null,
    });
    // Una firma rota corta antes de la segunda puerta: no hay re-fetch.
    expect(recording.urls).toHaveLength(0);
  });

  it("cuarentena un evento sin data.id en ninguna parte", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: body({ data: {} }), signatureHeader: signatureFor() }),
      deps()
    );

    expect(decision).toEqual({
      action: "quarantine",
      status: 200,
      reason: "missing_parts",
      row: null,
    });
  });

  it("cuarentena un evento sin x-request-id", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ requestId: null }),
      deps()
    );

    expect(decision).toEqual({
      action: "quarantine",
      status: 200,
      reason: "missing_parts",
      row: null,
    });
  });
});

describe("decideMercadoPagoWebhook: modo enforce", () => {
  it("rechaza con 401 una firma inválida y no deja fila", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ signatureHeader: signatureFor(DATA_ID, REQUEST_ID, TS, "otro-secreto") }),
      deps({ enforce: true })
    );

    expect(decision).toEqual({
      action: "reject",
      status: 401,
      reason: "mismatch",
    });
    expect(Object.hasOwn(decision, "row")).toBe(false);
  });

  it("rechaza con 401 un evento sin data.id", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: body({ data: {} }) }),
      deps({ enforce: true })
    );

    expect(decision).toEqual({
      action: "reject",
      status: 401,
      reason: "missing_parts",
    });
  });
});

describe("decideMercadoPagoWebhook: segunda puerta (re-fetch)", () => {
  it("cuarentena sin fila cuando MP no conoce el preapproval", async () => {
    const decision = await decideMercadoPagoWebhook(
      request(),
      deps({ fetchImpl: recordFetch(() => jsonResponse({}, 404)).fetchImpl })
    );

    expect(decision).toEqual({
      action: "quarantine",
      status: 200,
      reason: "not_found",
      row: null,
    });
  });

  it("cuarentena sin fila cuando la respuesta de MP no tiene la forma esperada", async () => {
    const decision = await decideMercadoPagoWebhook(
      request(),
      deps({ fetchImpl: recordFetch(() => jsonResponse({ hola: "chau" })).fetchImpl })
    );

    expect(decision).toEqual({
      action: "quarantine",
      status: 200,
      reason: "invalid_response",
      row: null,
    });
  });

  it("pide reintento cuando la red falla", async () => {
    const decision = await decideMercadoPagoWebhook(
      request(),
      deps({
        fetchImpl: recordFetch(() => {
          throw new TypeError("fetch failed");
        }).fetchImpl,
      })
    );

    expect(decision).toEqual({
      action: "retry",
      status: 503,
      reason: "network_error",
    });
  });

  it("pide reintento cuando el token no autoriza la lectura", async () => {
    const decision = await decideMercadoPagoWebhook(
      request(),
      deps({ fetchImpl: recordFetch(() => jsonResponse({}, 401)).fetchImpl })
    );

    expect(decision).toEqual({
      action: "retry",
      status: 503,
      reason: "unauthorized",
    });
  });

  it("pide reintento cuando MP responde un error transitorio", async () => {
    const decision = await decideMercadoPagoWebhook(
      request(),
      deps({ fetchImpl: recordFetch(() => jsonResponse({}, 500)).fetchImpl })
    );

    expect(decision).toEqual({
      action: "retry",
      status: 503,
      reason: "http_error",
    });
  });

  it("pide reintento cuando no hay access token configurado", async () => {
    const decision = await decideMercadoPagoWebhook(
      request(),
      deps({ config: { ...CONFIG, accessToken: "" } })
    );

    expect(decision).toEqual({
      action: "retry",
      status: 503,
      reason: "not_configured",
    });
  });
});

describe("decideMercadoPagoWebhook: cuerpos que no son JSON", () => {
  it("tolera un cuerpo no-JSON si el data.id vino en el query", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: "topic=preapproval&data.id=ignorado", queryDataId: DATA_ID }),
      deps()
    );

    expect(decision).toEqual({
      action: "accept",
      status: 200,
      row: {
        webhookId: `subscription_preapproval:${DATA_ID}:${REQUEST_ID}`,
        eventType: "subscription_preapproval",
        payload: { snapshot: SNAPSHOT, eventDate: null },
      },
    });
  });

  it("cuarentena un cuerpo no-JSON sin data.id en el query", async () => {
    const decision = await decideMercadoPagoWebhook(
      request({ rawBody: "no-es-json" }),
      deps()
    );

    expect(decision).toEqual({
      action: "quarantine",
      status: 200,
      reason: "missing_parts",
      row: null,
    });
  });
});

describe("decideMercadoPagoWebhook: nunca filtra secretos", () => {
  it("ningún motivo incluye el token, el secreto, la firma ni el cuerpo", async () => {
    const marcador = "cuerpo-marcador-unico";
    const rawBody = body({ reason: marcador });
    const firmaValida = signatureFor();
    const firmaRota = `ts=${TS},v1=${"0".repeat(64)}`;

    const escenarios: {
      nombre: string;
      req: MercadoPagoWebhookRequest;
      deps: MercadoPagoWebhookDeps;
    }[] = [
      {
        nombre: "firma rota en sombra",
        req: request({ rawBody, signatureHeader: firmaRota }),
        deps: deps(),
      },
      {
        nombre: "firma rota con enforce",
        req: request({ rawBody, signatureHeader: firmaRota }),
        deps: deps({ enforce: true }),
      },
      {
        nombre: "sin piezas para el manifest",
        req: request({ rawBody, requestId: null }),
        deps: deps({ enforce: true }),
      },
      {
        nombre: "recurso inexistente",
        req: request({ rawBody, signatureHeader: firmaValida }),
        deps: deps({ fetchImpl: recordFetch(() => jsonResponse({}, 404)).fetchImpl }),
      },
      {
        nombre: "red caída",
        req: request({ rawBody, signatureHeader: firmaValida }),
        deps: deps({
          fetchImpl: recordFetch(() => {
            throw new TypeError("fetch failed");
          }).fetchImpl,
        }),
      },
      {
        nombre: "token sin permiso",
        req: request({ rawBody, signatureHeader: firmaValida }),
        deps: deps({ fetchImpl: recordFetch(() => jsonResponse({}, 403)).fetchImpl }),
      },
    ];

    for (const escenario of escenarios) {
      const decision = await decideMercadoPagoWebhook(escenario.req, escenario.deps);

      if (decision.action === "accept") {
        throw new Error(`${escenario.nombre}: no debía aceptarse`);
      }

      expect(decision.reason, escenario.nombre).not.toContain(TOKEN);
      expect(decision.reason, escenario.nombre).not.toContain(SECRET);
      expect(decision.reason, escenario.nombre).not.toContain(marcador);
      expect(decision.reason, escenario.nombre).not.toContain("v1=");
      expect(decision.reason.length, escenario.nombre).toBeLessThan(64);
    }
  });
});
