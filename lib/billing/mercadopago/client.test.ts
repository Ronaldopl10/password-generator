import { describe, expect, it } from "vitest";

import {
  fetchPreapproval,
  searchPreapprovalsByExternalReference,
} from "@/lib/billing/mercadopago/client";

/**
 * Segundo portón del webhook de Mercado Pago: el body que llegó por el request
 * lo controla el atacante, así que el estado real se relee por API
 * (`GET /preapproval/{id}`) y **esa** respuesta es la que se aplica.
 *
 * `fetch` se inyecta: ningún test toca la red ni el `fetch` global. Lo que se
 * observa acá es exactamente lo que vería la API (URL, header) y lo que sale
 * del módulo (resultado mapeado, o el motivo del rechazo).
 */

const TOKEN = "APP_USR-1234567890123456-120414-abc123def456-987654321";
const ID = "2c4f9e1a7b3d4c5e6f708192";
const DEFAULT_BASE_URL = "https://api.mercadopago.com";

/** Respuesta completa tal como la devuelve MP (`/preapproval/{id}`). */
const PREAPPROVAL_BODY = {
  id: ID,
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
  next_billing_date: "2026-12-04T12:00:00.000-04:00",
};

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

interface RecordedFetch {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
}

/** `fetch` falso que registra lo que se le pidió y responde lo que diga el test. */
function recordFetch(
  respond: (call: RecordedCall) => Promise<Response> | Response
): RecordedFetch {
  const calls: RecordedCall[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const call: RecordedCall = { url, init };

    calls.push(call);

    return respond(call);
  };

  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Los headers en minúsculas, venga un objeto, un array o un `Headers`. */
function headersOf(init: RequestInit | undefined): Record<string, string> {
  const headers = init?.headers;
  const normalized: Record<string, string> = {};

  if (headers === undefined) {
    return normalized;
  }

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      normalized[key.toLowerCase()] = value;
    });

    return normalized;
  }

  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      normalized[key.toLowerCase()] = value;
    }

    return normalized;
  }

  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }

  return normalized;
}

/** Todos los caminos de error, para revisarlos juntos. */
async function failureResults(): Promise<unknown[]> {
  const cases: Array<() => Promise<unknown>> = [
    () =>
      fetchPreapproval(ID, {
        accessToken: "",
        fetchImpl: recordFetch(() => jsonResponse(PREAPPROVAL_BODY)).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => jsonResponse({}, 404)).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => jsonResponse({}, 401)).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => jsonResponse({}, 403)).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => jsonResponse({}, 500)).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => jsonResponse({}, 429)).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => Promise.reject(new Error("sin red")))
          .fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => new Response("no es json")).fetchImpl,
      }),
    () =>
      fetchPreapproval(ID, {
        accessToken: TOKEN,
        fetchImpl: recordFetch(() => jsonResponse({ status: "authorized" }))
          .fetchImpl,
      }),
  ];

  const results: unknown[] = [];

  for (const run of cases) {
    results.push(await run());
  }

  return results;
}

describe("fetchPreapproval: request", () => {
  it("pega en {baseUrl}/preapproval/{id} con el Bearer del access token", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    await fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DEFAULT_BASE_URL}/preapproval/${ID}`);
    expect(calls[0].init?.method).toBe("GET");
    expect(headersOf(calls[0].init).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("respeta un baseUrl propio y no deja barras dobles al final", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    await fetchPreapproval(ID, {
      accessToken: TOKEN,
      fetchImpl,
      baseUrl: "https://api.example.com/",
    });

    expect(calls[0].url).toBe(`https://api.example.com/preapproval/${ID}`);
  });

  it("escapa el id con encodeURIComponent", async () => {
    const rawId = "2c4f/9e1a 7b3d#4c5e";
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    await fetchPreapproval(rawId, { accessToken: TOKEN, fetchImpl });

    expect(calls[0].url).toBe(
      `${DEFAULT_BASE_URL}/preapproval/2c4f%2F9e1a%207b3d%234c5e`
    );
  });
});

describe("fetchPreapproval: mapeo de la respuesta", () => {
  it("pasa snake_case a camelCase y anida auto_recurring", async () => {
    const { fetchImpl } = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({
      ok: true,
      preapproval: {
        id: ID,
        status: "authorized",
        externalReference: "user_123",
        reason: "starter",
        preapprovalPlanId: "2c4f9e1a7b3d4c5e6f708199",
        transactionAmount: 19900,
        currencyId: "COP",
        frequency: 1,
        frequencyType: "months",
        nextBillingDate: "2026-12-04T12:00:00.000-04:00",
      },
    });
  });

  it("deja en null los opcionales que no vinieron, sin perder id ni status", async () => {
    const { fetchImpl } = recordFetch(() =>
      jsonResponse({ id: ID, status: "pending" })
    );

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({
      ok: true,
      preapproval: {
        id: ID,
        status: "pending",
        externalReference: null,
        reason: null,
        preapprovalPlanId: null,
        transactionAmount: null,
        currencyId: null,
        frequency: null,
        frequencyType: null,
        nextBillingDate: null,
      },
    });
  });

  it("deja en null los opcionales con tipo equivocado en vez de tirar", async () => {
    const { fetchImpl } = recordFetch(() =>
      jsonResponse({
        id: ID,
        status: "authorized",
        external_reference: 42,
        reason: { texto: "starter" },
        preapproval_plan_id: ["plan"],
        auto_recurring: "mensual",
        next_billing_date: 1704908010,
      })
    );

    const result = await fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl });

    expect(result).toEqual({
      ok: true,
      preapproval: {
        id: ID,
        status: "authorized",
        externalReference: null,
        reason: null,
        preapprovalPlanId: null,
        transactionAmount: null,
        currencyId: null,
        frequency: null,
        frequencyType: null,
        nextBillingDate: null,
      },
    });
  });

  it("ignora auto_recurring que no es un objeto", async () => {
    const { fetchImpl } = recordFetch(() =>
      jsonResponse({
        id: ID,
        status: "authorized",
        auto_recurring: [19900],
      })
    );

    const result = await fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl });

    expect(result).toEqual({
      ok: true,
      preapproval: {
        id: ID,
        status: "authorized",
        externalReference: null,
        reason: null,
        preapprovalPlanId: null,
        transactionAmount: null,
        currencyId: null,
        frequency: null,
        frequencyType: null,
        nextBillingDate: null,
      },
    });
  });
});

describe("fetchPreapproval: status HTTP", () => {
  it("404 es not_found y no se confunde con un error de red", async () => {
    const { fetchImpl } = recordFetch(() => jsonResponse({ message: "no" }, 404));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "not_found" });
  });

  it.each([401, 403])("%i es unauthorized", async (status) => {
    const { fetchImpl } = recordFetch(() => jsonResponse({}, status));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "unauthorized" });
  });

  it.each([500, 429])("%i es http_error y no tira", async (status) => {
    const { fetchImpl } = recordFetch(() => jsonResponse({}, status));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "http_error" });
  });

  it("un fetch que rechaza es network_error y no tira", async () => {
    const { fetchImpl } = recordFetch(() => Promise.reject(new Error("sin red")));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "network_error" });
  });
});

describe("fetchPreapproval: respuestas inválidas", () => {
  it("un body que no es JSON es invalid_response", async () => {
    const { fetchImpl } = recordFetch(() => new Response("<html>502</html>"));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "invalid_response" });
  });

  it.each(["null", "[]", '"authorized"', "42"])(
    "un JSON que no es objeto (%s) es invalid_response",
    async (body) => {
      const { fetchImpl } = recordFetch(() => new Response(body));

      await expect(
        fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
      ).resolves.toEqual({ ok: false, reason: "invalid_response" });
    }
  );

  it("sin un id string es invalid_response", async () => {
    const { fetchImpl } = recordFetch(() =>
      jsonResponse({ id: 42, status: "authorized" })
    );

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "invalid_response" });
  });

  it("sin un status string es invalid_response", async () => {
    const { fetchImpl } = recordFetch(() => jsonResponse({ id: ID }));

    await expect(
      fetchPreapproval(ID, { accessToken: TOKEN, fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "invalid_response" });
  });
});

describe("fetchPreapproval: configuración", () => {
  it("sin access token es not_configured y no llama a fetch", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    await expect(
      fetchPreapproval(ID, { accessToken: "", fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("un access token de sólo espacios también es not_configured y no llama a fetch", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(PREAPPROVAL_BODY));

    await expect(
      fetchPreapproval(ID, { accessToken: "   \t ", fetchImpl })
    ).resolves.toEqual({ ok: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });
});

describe("fetchPreapproval: el token no se filtra", () => {
  it("ningún resultado de error incluye el access token", async () => {
    const results = await failureResults();

    expect(results).toHaveLength(9);

    for (const result of results) {
      const serialized = JSON.stringify(result);

      expect(result).not.toEqual(expect.objectContaining({ ok: true }));
      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain("APP_USR-");
      expect(serialized).not.toContain(TOKEN.slice(0, 20));
    }
  });
});

/**
 * Búsqueda por usuario (`GET /preapproval/search`).
 *
 * Mercado Pago identifica al dueño de un preapproval por `external_reference`
 * (el userId que manda nuestro checkout), no por el id del preapproval: un
 * usuario puede tener varios por checkouts repetidos. Por eso el `externalId`
 * guardado es sólo una pista y esta búsqueda es la fuente de verdad.
 */
const OTHER_ID = "9f1a2b3c4d5e6f708192a3b4";

/** Un elemento de `results`, con la forma que devuelve MP. */
function searchItem(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    status: "authorized",
    external_reference: "user_123",
    reason: "IronKey Starter - $2.99 USD/month",
    preapproval_plan_id: "2c4f9e1a7b3d4c5e6f708199",
    auto_recurring: {
      transaction_amount: 12600,
      currency_id: "COP",
      frequency: 1,
      frequency_type: "months",
    },
    next_billing_date: "2026-12-04T12:00:00.000-04:00",
    date_created: "2026-12-01T10:00:00.000-04:00",
    ...overrides,
  };
}

/** Respuesta completa de la búsqueda, con los `results` que diga el test. */
function searchBody(results: unknown[]): Record<string, unknown> {
  return {
    paging: { total: results.length, limit: 10, offset: 0 },
    results,
  };
}

describe("searchPreapprovalsByExternalReference: request", () => {
  it("pega en {baseUrl}/preapproval/search con external_reference y el Bearer del token", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(searchBody([])));

    await searchPreapprovalsByExternalReference("user_123", {
      accessToken: TOKEN,
      fetchImpl,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      `${DEFAULT_BASE_URL}/preapproval/search?external_reference=user_123&limit=10`
    );
    expect(calls[0].init?.method).toBe("GET");
    expect(headersOf(calls[0].init).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("escapa la referencia y usa el `limit` que se le pida", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(searchBody([])));

    await searchPreapprovalsByExternalReference("user 12/3#4", {
      accessToken: TOKEN,
      fetchImpl,
      limit: 3,
    });

    expect(calls[0].url).toBe(
      `${DEFAULT_BASE_URL}/preapproval/search?external_reference=user%2012%2F3%234&limit=3`
    );
  });

  it("respeta un baseUrl propio y no deja barras dobles al final", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(searchBody([])));

    await searchPreapprovalsByExternalReference("user_123", {
      accessToken: TOKEN,
      fetchImpl,
      baseUrl: "https://api.example.com/",
    });

    expect(calls[0].url).toBe(
      "https://api.example.com/preapproval/search?external_reference=user_123&limit=10"
    );
  });
});

describe("searchPreapprovalsByExternalReference: mapeo de la respuesta", () => {
  it("normaliza cada preapproval y descarta los que no se pueden leer", async () => {
    const { fetchImpl } = recordFetch(() =>
      jsonResponse(
        searchBody([
          searchItem(),
          null,
          "basura",
          { status: "authorized" },
          searchItem({ id: OTHER_ID, status: "pending" }),
        ])
      )
    );

    const result = await searchPreapprovalsByExternalReference("user_123", {
      accessToken: TOKEN,
      fetchImpl,
    });

    expect(result).toEqual({
      ok: true,
      preapprovals: [
        {
          id: ID,
          status: "authorized",
          externalReference: "user_123",
          reason: "IronKey Starter - $2.99 USD/month",
          preapprovalPlanId: "2c4f9e1a7b3d4c5e6f708199",
          transactionAmount: 12600,
          currencyId: "COP",
          frequency: 1,
          frequencyType: "months",
          nextBillingDate: "2026-12-04T12:00:00.000-04:00",
        },
        {
          id: OTHER_ID,
          status: "pending",
          externalReference: "user_123",
          reason: "IronKey Starter - $2.99 USD/month",
          preapprovalPlanId: "2c4f9e1a7b3d4c5e6f708199",
          transactionAmount: 12600,
          currencyId: "COP",
          frequency: 1,
          frequencyType: "months",
          nextBillingDate: "2026-12-04T12:00:00.000-04:00",
        },
      ],
    });
  });

  it("un 200 sin resultados es una lista vacía, no un fallo", async () => {
    const { fetchImpl } = recordFetch(() => jsonResponse(searchBody([])));

    await expect(
      searchPreapprovalsByExternalReference("user_123", {
        accessToken: TOKEN,
        fetchImpl,
      })
    ).resolves.toEqual({ ok: true, preapprovals: [] });
  });

  it("ordena el más reciente primero según `date_created`, sin tocar el orden de los que no traen fecha", async () => {
    const { fetchImpl } = recordFetch(() =>
      jsonResponse(
        searchBody([
          searchItem({ id: "viejo", date_created: "2026-11-01T10:00:00.000-04:00" }),
          searchItem({ id: "sin_fecha", date_created: undefined }),
          searchItem({ id: "nuevo", date_created: "2026-12-01T10:00:00.000-04:00" }),
        ])
      )
    );

    const result = await searchPreapprovalsByExternalReference("user_123", {
      accessToken: TOKEN,
      fetchImpl,
    });

    expect(result.ok && result.preapprovals.map((item) => item.id)).toEqual([
      "nuevo",
      "viejo",
      "sin_fecha",
    ]);
  });
});

describe("searchPreapprovalsByExternalReference: status HTTP", () => {
  it.each([401, 403])("%i es unauthorized", async (status) => {
    const { fetchImpl } = recordFetch(() => jsonResponse({ message: "no" }, status));

    await expect(
      searchPreapprovalsByExternalReference("user_123", {
        accessToken: TOKEN,
        fetchImpl,
      })
    ).resolves.toEqual({ ok: false, reason: "unauthorized" });
  });

  it.each([404, 500, 429])(
    "%i es http_error: acá un 404 no significa `not_found`",
    async (status) => {
      const { fetchImpl } = recordFetch(() => jsonResponse({}, status));

      await expect(
        searchPreapprovalsByExternalReference("user_123", {
          accessToken: TOKEN,
          fetchImpl,
        })
      ).resolves.toEqual({ ok: false, reason: "http_error" });
    }
  );

  it("un fetch que rechaza es network_error y no tira", async () => {
    const { fetchImpl } = recordFetch(() => Promise.reject(new Error("sin red")));

    await expect(
      searchPreapprovalsByExternalReference("user_123", {
        accessToken: TOKEN,
        fetchImpl,
      })
    ).resolves.toEqual({ ok: false, reason: "network_error" });
  });
});

describe("searchPreapprovalsByExternalReference: respuestas inválidas", () => {
  it("un body que no es JSON es invalid_response", async () => {
    const { fetchImpl } = recordFetch(() => new Response("<html>502</html>"));

    await expect(
      searchPreapprovalsByExternalReference("user_123", {
        accessToken: TOKEN,
        fetchImpl,
      })
    ).resolves.toEqual({ ok: false, reason: "invalid_response" });
  });

  it.each([
    "null",
    "[]",
    '"authorized"',
    "{}",
    '{"results":{}}',
    '{"results":null}',
  ])("un body sin array `results` (%s) es invalid_response", async (body) => {
    const { fetchImpl } = recordFetch(() => new Response(body));

    await expect(
      searchPreapprovalsByExternalReference("user_123", {
        accessToken: TOKEN,
        fetchImpl,
      })
    ).resolves.toEqual({ ok: false, reason: "invalid_response" });
  });
});

describe("searchPreapprovalsByExternalReference: configuración", () => {
  it("sin access token es not_configured y no llama a fetch", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(searchBody([])));

    await expect(
      searchPreapprovalsByExternalReference("user_123", {
        accessToken: "   ",
        fetchImpl,
      })
    ).resolves.toEqual({ ok: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("sin external_reference no consulta la cuenta entera", async () => {
    const { fetchImpl, calls } = recordFetch(() => jsonResponse(searchBody([])));

    for (const reference of ["", "   "]) {
      await expect(
        searchPreapprovalsByExternalReference(reference, {
          accessToken: TOKEN,
          fetchImpl,
        })
      ).resolves.toEqual({ ok: false, reason: "not_configured" });
    }

    expect(calls).toHaveLength(0);
  });
});

describe("searchPreapprovalsByExternalReference: el token no se filtra", () => {
  it("ningún error incluye el access token", async () => {
    const runs: Array<() => Promise<unknown>> = [
      () =>
        searchPreapprovalsByExternalReference("user_123", {
          accessToken: TOKEN,
          fetchImpl: recordFetch(() => jsonResponse({}, 500)).fetchImpl,
        }),
      () =>
        searchPreapprovalsByExternalReference("user_123", {
          accessToken: TOKEN,
          fetchImpl: recordFetch(() => jsonResponse({}, 401)).fetchImpl,
        }),
      () =>
        searchPreapprovalsByExternalReference("user_123", {
          accessToken: TOKEN,
          fetchImpl: recordFetch(() => new Response("no es json")).fetchImpl,
        }),
    ];

    for (const run of runs) {
      const serialized = JSON.stringify(await run());

      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain("APP_USR-");
    }
  });
});
