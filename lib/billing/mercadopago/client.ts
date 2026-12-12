/**
 * Segundo portón del webhook de Mercado Pago: se relee el preapproval por API.
 *
 * Que la firma `x-signature` valide (ver `signature.ts`) sólo prueba quién
 * mandó el request. El **contenido** del body sigue siendo input del atacante,
 * así que el estado de la suscripción se contrasta contra
 * `GET /preapproval/{id}` y se aplica **esa** respuesta, nunca el body.
 *
 * Puro de globals: `fetch` se inyecta. El default es `globalThis.fetch`, pero
 * los tests pasan siempre un doble, así que ningún test toca la red. Sin
 * prisma, sin `process.env` y sin logs: el access token no puede terminar en un
 * mensaje ni en un valor de retorno.
 */

/** Preapproval tal como lo devuelve MP, ya pasado a camelCase. */
export interface PreapprovalSnapshot {
  id: string;
  status: string;
  externalReference: string | null;
  reason: string | null;
  preapprovalPlanId: string | null;
  transactionAmount: number | null;
  currencyId: string | null;
  frequency: number | null;
  frequencyType: string | null;
  nextBillingDate: string | null;
}

/**
 * Por qué no se pudo leer el preapproval. Nunca transporta el token ni la
 * respuesta cruda: esto termina en logs y en `BillingWebhookEvent.lastError`.
 */
export type PreapprovalFailureReason =
  /** No hay access token: no se puede consultar nada. */
  | "not_configured"
  /** MP no conoce ese preapproval (`404`). */
  | "not_found"
  /** El token no sirve o no tiene permiso (`401`, `403`). */
  | "unauthorized"
  /** Cualquier otro status no-2xx (`500`, `429`, …). */
  | "http_error"
  /** El request no llegó: se rechazó o se cortó la conexión. */
  | "network_error"
  /** Llegó una respuesta, pero no tiene la forma esperada. */
  | "invalid_response";

export type PreapprovalLookup =
  | { ok: true; preapproval: PreapprovalSnapshot }
  | { ok: false; reason: PreapprovalFailureReason };

export interface FetchPreapprovalOptions {
  /** `MP_ACCESS_TOKEN`, ya validado por `readMercadoPagoConfig`. */
  accessToken: string;
  /** `fetch` inyectable: el default es `globalThis.fetch`, los tests pasan el suyo. */
  fetchImpl?: typeof fetch;
  /** Base de la API. Se sobreescribe en tests para no salir a la red. */
  baseUrl?: string;
}

const DEFAULT_BASE_URL = "https://api.mercadopago.com";

/** Un valor que se puede leer por clave (objeto JSON, sin arrays ni `null`). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Un string de verdad; todo lo demás (ausente, número, objeto) es `null`. */
function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Un número finito de verdad; `NaN` e `Infinity` son `null`. */
function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Arma el snapshot, o `null` si la respuesta no sirve.
 *
 * `id` y `status` son obligatorios (sin ellos el evento no identifica nada). El
 * resto es opcional: se degrada a `null` en lugar de tirar, porque un campo
 * nuevo o ausente en MP no puede voltear el webhook entero.
 *
 * Es pública porque la respuesta de **creación** (`POST /preapproval`) tiene la
 * misma forma que la de lectura: el mismo mapeo sirve para guardar el
 * preapproval recién creado sin esperar al webhook.
 */
export function toPreapprovalSnapshot(raw: unknown): PreapprovalSnapshot | null {
  if (!isRecord(raw)) {
    return null;
  }

  const id = readString(raw.id);
  const status = readString(raw.status);

  if (id === null || status === null) {
    return null;
  }

  const autoRecurring = isRecord(raw.auto_recurring) ? raw.auto_recurring : null;

  return {
    id,
    status,
    externalReference: readString(raw.external_reference),
    reason: readString(raw.reason),
    preapprovalPlanId: readString(raw.preapproval_plan_id),
    transactionAmount: readNumber(autoRecurring?.transaction_amount),
    currencyId: readString(autoRecurring?.currency_id),
    frequency: readNumber(autoRecurring?.frequency),
    frequencyType: readString(autoRecurring?.frequency_type),
    nextBillingDate: readString(raw.next_billing_date),
  };
}

/**
 * Lee un preapproval por id. Nunca tira: todo fallo se devuelve como `reason`.
 *
 * El orden de los chequeos importa. Primero la config (sin token no se llama a
 * MP), después el request y recién al final el body: un `404` o un `401` se
 * informa como tal aunque la respuesta no traiga JSON.
 */
export async function fetchPreapproval(
  id: string,
  options: FetchPreapprovalOptions
): Promise<PreapprovalLookup> {
  const accessToken = options.accessToken.trim();

  if (!accessToken) {
    return { ok: false, reason: "not_configured" };
  }

  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const url = `${baseUrl}/preapproval/${encodeURIComponent(id)}`;

  let response: Response;

  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });
  } catch {
    // Red caída, DNS, timeout: no es culpa del evento. Sin detalle a propósito,
    // el mensaje del error podría arrastrar el header con el token.
    return { ok: false, reason: "network_error" };
  }

  if (response.status === 404) {
    return { ok: false, reason: "not_found" };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: "unauthorized" };
  }

  if (!response.ok) {
    return { ok: false, reason: "http_error" };
  }

  let body: unknown;

  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "invalid_response" };
  }

  const preapproval = toPreapprovalSnapshot(body);

  if (preapproval === null) {
    return { ok: false, reason: "invalid_response" };
  }

  return { ok: true, preapproval };
}
