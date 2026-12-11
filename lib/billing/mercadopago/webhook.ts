/**
 * Decisión del webhook de Mercado Pago: la parte testeable del route handler.
 *
 * Acá se compone el pipeline completo y nada más: cuerpo crudo → firma
 * (`signature.ts`) → re-lectura del preapproval por API (`client.ts`) →
 * decisión (aceptar, cuarentena, reintentar o rechazar). El route handler queda
 * como adaptador de I/O: lee headers y query, persiste y responde.
 *
 * Puro: sin prisma, sin `process.env`, sin `fetch` global y sin logs. Todo entra
 * por `deps`, así el test corre sin base de datos y sin red.
 *
 * Invariante (S3/S4): el body lo controla el atacante. Sólo se usa para
 * identificar el recurso (`data.id`) y para etiquetas de la fila (`type`, `id`,
 * `date_created`); el estado de la suscripción sale **siempre** de la respuesta
 * de la API. Sin firma válida no hay re-lectura, y sin snapshot no hay fila que
 * el drenaje pueda aplicar.
 *
 * Ningún `reason` transporta el access token, el secreto del webhook, la firma
 * ni el cuerpo: son enums tipados (`SignatureFailure`, `PreapprovalFailureReason`)
 * porque terminan en logs y en `BillingWebhookEvent.lastError`.
 */

import type { PreapprovalSnapshot } from "./client";
import { fetchPreapproval } from "./client";
import type { MercadoPagoConfig } from "./env";
import type { SignatureFailure } from "./signature";
import { verifyMercadoPagoSignature } from "./signature";

/** Lo único que el handler sabe del request, ya extraído. */
export interface MercadoPagoWebhookRequest {
  /** Cuerpo CRUDO, tal como llegó. Nunca se parsea antes de verificar. */
  rawBody: string;
  signatureHeader: string | null;
  requestId: string | null;
  /** `data.id` del query string, si vino. */
  queryDataId: string | null;
}

export interface MercadoPagoWebhookDeps {
  config: MercadoPagoConfig;
  /** `true` = rechaza con `401`; `false` = modo sombra (cuarentena con `200`). */
  enforce: boolean;
  /** Se pasa a `fetchPreapproval`; los tests inyectan el suyo. */
  fetchImpl?: typeof fetch;
  /**
   * Reloj inyectable. Reservado: hoy ninguna regla depende del tiempo (la
   * ventana de antigüedad de la firma está apagada porque MP reintenta durante
   * horas). Se deja en el contrato para no cambiar la firma de la función
   * cuando esa ventana se active.
   */
  now?: Date;
}

/** Fila lista para persistir en `BillingWebhookEvent`. */
export interface MercadoPagoWebhookRow {
  webhookId: string;
  eventType: string;
  payload: { snapshot: PreapprovalSnapshot; eventDate: string | null };
}

export type MercadoPagoWebhookDecision =
  | { action: "accept"; status: 200; row: MercadoPagoWebhookRow }
  | {
      action: "quarantine";
      status: 200;
      reason: string;
      row: MercadoPagoWebhookRow | null;
    }
  | { action: "retry"; status: 503; reason: string }
  | { action: "reject"; status: 401; reason: string };

/** Tipo de notificación por defecto: es el que MP manda para un preapproval. */
const DEFAULT_EVENT_TYPE = "subscription_preapproval";

/** Etiqueta del `webhookId` compuesto cuando el request no trae `x-request-id`. */
const NO_REQUEST_ID = "no-request-id";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** String con contenido, ya recortado; `null` si está vacío o no es string. */
function nonEmptyString(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";

  return text ? text : null;
}

/**
 * Lo poco que se lee del cuerpo: identificación y etiquetas, nunca estado.
 *
 * Un cuerpo que no es JSON (o que ni siquiera es un objeto) se tolera y no
 * aporta ninguna pieza: MP también manda notificaciones con el `data.id` sólo en
 * el query string. El cuerpo crudo no se re-serializa: la firma se calcula sobre
 * el `data.id` del manifest, no sobre el texto del body.
 */
function readBody(rawBody: string): {
  dataId: string | null;
  type: string | null;
  id: string | null;
  dateCreated: string | null;
} {
  const empty = { dataId: null, type: null, id: null, dateCreated: null };

  if (!rawBody.trim()) {
    return empty;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return empty;
  }

  if (!isRecord(parsed)) {
    return empty;
  }

  const data = isRecord(parsed.data) ? parsed.data : null;

  return {
    dataId: nonEmptyString(data?.id),
    type: nonEmptyString(parsed.type),
    id: nonEmptyString(parsed.id),
    dateCreated: nonEmptyString(parsed.date_created),
  };
}

/**
 * Resultado de una firma que no valida: `401` con enforce, cuarentena sin él.
 *
 * En modo sombra el evento se registra como `ignored` (fila `null` acá: sin
 * snapshot no hay nada que aplicar) y se responde `200`, así MP no reintenta y
 * el owner ve el tráfico real antes de encender el `401`. Nunca hay una ventana
 * en la que datos sin verificar escriban en `Subscription`.
 */
function onSignatureFailure(
  enforce: boolean,
  reason: SignatureFailure
): MercadoPagoWebhookDecision {
  return enforce
    ? { action: "reject", status: 401, reason }
    : { action: "quarantine", status: 200, reason, row: null };
}

/**
 * Decide qué hacer con una notificación de MP. Nunca tira: todo fallo se
 * devuelve como acción.
 *
 * El orden manda. Primero se identifica el recurso, después se verifica la
 * firma, recién entonces se consulta la API y al final se arma la fila: un
 * request sin firma válida jamás provoca una lectura (ni un evento aceptado), y
 * un evento aceptado siempre trae un snapshot releído de MP.
 */
export async function decideMercadoPagoWebhook(
  request: MercadoPagoWebhookRequest,
  deps: MercadoPagoWebhookDeps
): Promise<MercadoPagoWebhookDecision> {
  const parsed = readBody(request.rawBody);

  // El query string gana sobre el cuerpo: es lo que MP firma en el manifest y
  // lo que quedó en la URL que se registró.
  const dataId = request.queryDataId?.trim() || parsed.dataId || null;

  const verification = verifyMercadoPagoSignature(
    {
      signatureHeader: request.signatureHeader,
      requestId: request.requestId,
      dataId,
    },
    { secret: deps.config.webhookSecret }
  );

  if (!verification.valid) {
    return onSignatureFailure(deps.enforce, verification.reason);
  }

  // Inalcanzable con la firma ya verificada: sin `data.id` la verificación
  // falla con `missing_parts`. El chequeo existe para estrechar el tipo.
  if (dataId === null) {
    return onSignatureFailure(deps.enforce, "missing_parts");
  }

  // Segunda puerta: el estado que se aplica es el que devuelve la API.
  const lookup = await fetchPreapproval(dataId, {
    accessToken: deps.config.accessToken,
    fetchImpl: deps.fetchImpl,
  });

  if (!lookup.ok) {
    // Un recurso borrado o inusable no se arregla reintentando: se cierra.
    if (lookup.reason === "not_found" || lookup.reason === "invalid_response") {
      return {
        action: "quarantine",
        status: 200,
        reason: lookup.reason,
        row: null,
      };
    }

    // Fallo transitorio o config rota: que MP reintente. Nunca se inventa un
    // estado a partir del body.
    return { action: "retry", status: 503, reason: lookup.reason };
  }

  const eventType = parsed.type ?? DEFAULT_EVENT_TYPE;

  // `id` del cuerpo es la clave de idempotencia de MP. Sin él se arma una
  // compuesta con las tres piezas que identifican la notificación; el
  // `no-request-id` es defensivo (la firma exige el header), no un caso real.
  const webhookId =
    parsed.id ?? `${eventType}:${dataId}:${request.requestId ?? NO_REQUEST_ID}`;

  return {
    action: "accept",
    status: 200,
    row: {
      webhookId,
      eventType,
      payload: { snapshot: lookup.preapproval, eventDate: parsed.dateCreated },
    },
  };
}
