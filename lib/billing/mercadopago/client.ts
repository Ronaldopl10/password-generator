/**
 * Segundo portón del webhook de Mercado Pago: se relee el preapproval por API.
 *
 * Que la firma `x-signature` valide (ver `signature.ts`) sólo prueba quién
 * mandó el request. El **contenido** del body sigue siendo input del atacante,
 * así que el estado de la suscripción se contrasta contra la API de MP y se
 * aplica **esa** respuesta, nunca el body.
 *
 * La lectura puede ser por id (`GET /preapproval/{id}`, `fetchPreapproval`) o
 * por usuario (`GET /preapproval/search?external_reference=…`,
 * `searchPreapprovalsByExternalReference`). Para MP la identidad del dueño es
 * `external_reference`, no el id del preapproval: un usuario puede tener varios
 * preapprovals por checkouts repetidos, así que la búsqueda por usuario es la
 * fuente de verdad y el id guardado es sólo una pista.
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

/** Lo mismo que `FetchPreapprovalOptions`, más cuántos resultados pedir. */
export interface SearchPreapprovalsOptions extends FetchPreapprovalOptions {
  /** Tope de resultados; por defecto `DEFAULT_SEARCH_LIMIT`. */
  limit?: number;
}

/**
 * Resultado de buscar preapprovals de un usuario.
 *
 * En el caso `ok` la lista viene **más reciente primero**, según `date_created`
 * de MP cuando venga (los que no traen fecha quedan al final, en el orden en
 * que los devolvió la API). Esa lista puede ser vacía: un usuario sin
 * preapprovals no es un error.
 */
export type PreapprovalSearchResult =
  | { ok: true; preapprovals: PreapprovalSnapshot[] }
  | { ok: false; reason: PreapprovalFailureReason };

const DEFAULT_BASE_URL = "https://api.mercadopago.com";

/** Cuántos preapprovals pide una búsqueda si el llamador no dice otra cosa. */
const DEFAULT_SEARCH_LIMIT = 10;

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
 * Instante de un campo de fecha de MP (ISO o epoch ms), o `null` si no se
 * puede leer. Sirve para ordenar sin romper con formatos que no esperábamos.
 */
function readInstant(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  const parsed = new Date(trimmed);

  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

/** Orden descendente por instante; sin fecha va después de los que sí la traen. */
function compareByCreatedAtDesc(a: number | null, b: number | null): number {
  if (a === null && b === null) {
    return 0;
  }

  if (a === null) {
    return 1;
  }

  if (b === null) {
    return -1;
  }

  return b - a;
}

/**
 * Busca los preapprovals de un usuario por `external_reference`.
 *
 * Mercado Pago identifica al **dueño** de un preapproval por este campo (el
 * `userId` que manda nuestro checkout), no por el id del preapproval: un mismo
 * usuario puede tener varios preapprovals por checkouts repetidos. Por eso esta
 * búsqueda es la fuente de verdad de su estado y el id guardado es sólo una
 * pista.
 *
 * Un `200` sin resultados es una lista vacía, no un fallo. Nunca tira: todo
 * fallo se devuelve como `reason`. Sin token o sin referencia no se llama a MP:
 * una búsqueda con `external_reference` vacío devolvería la cuenta entera, así
 * que se falla cerrado como `not_configured`.
 */
export async function searchPreapprovalsByExternalReference(
  externalReference: string,
  options: SearchPreapprovalsOptions
): Promise<PreapprovalSearchResult> {
  const accessToken = options.accessToken.trim();
  const reference = externalReference.trim();

  if (!accessToken || !reference) {
    return { ok: false, reason: "not_configured" };
  }

  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const requestedLimit = options.limit;
  const limit =
    requestedLimit !== undefined &&
    Number.isFinite(requestedLimit) &&
    requestedLimit >= 1
      ? Math.trunc(requestedLimit)
      : DEFAULT_SEARCH_LIMIT;
  const url = `${baseUrl}/preapproval/search?external_reference=${encodeURIComponent(reference)}&limit=${limit}`;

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
    // Igual que en `fetchPreapproval`: sin detalle, el error podría arrastrar
    // el header con el token.
    return { ok: false, reason: "network_error" };
  }

  // Acá no hay `not_found`: el 404 de esta ruta es un error de la consulta, no
  // "ese preapproval no existe".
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

  if (!isRecord(body) || !Array.isArray(body.results)) {
    return { ok: false, reason: "invalid_response" };
  }

  const entries: Array<{
    snapshot: PreapprovalSnapshot;
    createdAt: number | null;
  }> = [];

  for (const raw of body.results) {
    const snapshot = toPreapprovalSnapshot(raw);

    if (snapshot === null) {
      continue;
    }

    entries.push({
      snapshot,
      createdAt: isRecord(raw) ? readInstant(raw.date_created) : null,
    });
  }

  entries.sort((a, b) => compareByCreatedAtDesc(a.createdAt, b.createdAt));

  return { ok: true, preapprovals: entries.map((entry) => entry.snapshot) };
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
