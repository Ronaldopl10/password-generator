/**
 * Verificación de la firma de los webhooks de Mercado Pago.
 *
 * Puro: sin prisma, sin red y sin `process.env`. Entra lo que llegó por el
 * request (header `x-signature`, `x-request-id` y el `data.id` del recurso) y
 * sale la decisión. El route handler queda como orquestación y el test corre
 * sin base de datos.
 *
 * Mercado Pago firma con la clave secreta del webhook un manifest armado con
 * las tres piezas del request:
 *
 *     x-signature:  ts=1704908010,v1=<hmac-sha256 hex>
 *     x-request-id: <id del request>
 *     data.id:      <id del recurso>   (query o body)
 *
 *     manifest: id:<data.id en minúsculas>;request-id:<x-request-id>;ts:<ts>;
 *
 * Que la firma valide **no** vuelve confiable al body: sólo prueba que la
 * mandó quien tiene la clave. El contenido se contrasta contra la API (ver
 * `client.ts`). Las dos puertas son independientes a propósito.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Header con `ts` y uno o más `v1`. */
export const SIGNATURE_HEADER = "x-signature";
/** Header con el id del request que se firmó. */
export const REQUEST_ID_HEADER = "x-request-id";

/** Por qué no se aceptó una firma. Nunca incluye secretos ni el header crudo. */
export type SignatureFailure =
  /** No vino el header, o vino vacío. */
  | "missing_header"
  /** Vino el header pero no se le puede sacar `ts` + `v1`. */
  | "malformed_header"
  /** Faltan las piezas que forman parte del manifest. */
  | "missing_parts"
  /** No hay clave secreta configurada: no se puede verificar nada. */
  | "missing_secret"
  /** La firma no corresponde al manifest. */
  | "mismatch"
  /** La firma es buena pero el `ts` quedó fuera de la ventana pedida. */
  | "stale";

export type SignatureVerification =
  | { valid: true }
  | { valid: false; reason: SignatureFailure };

/** Lo único que la verificación necesita del request. */
export interface SignatureInput {
  /** Valor crudo de `x-signature`. */
  signatureHeader: string | null | undefined;
  /** Valor crudo de `x-request-id`. */
  requestId: string | null | undefined;
  /** `data.id` del query string o del body. */
  dataId: string | null | undefined;
}

export interface VerifyOptions {
  /** Clave secreta del webhook, tal como está en el panel de MP. */
  secret: string;
  /**
   * Ventana de antigüedad en segundos. **Opcional y sin default a propósito**:
   * MP reintenta durante horas, así que rechazar por reloj corta eventos
   * legítimos diferidos. Si se activa, conviene mirar primero el historial de
   * notificaciones y no dejarlo en un valor menor a lo que tardan los reintentos.
   */
  maxAgeSeconds?: number;
  /** Reloj inyectable para el test. */
  now?: Date;
}

/** Un `v1` válido es el hex de un SHA-256 (64 caracteres). */
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

/**
 * Arma el manifest que firma Mercado Pago.
 *
 * El `data.id` va en minúsculas porque MP lo indica para ids alfanuméricos (para
 * ids numéricos no cambia nada). El orden y los `;` finales son parte del
 * contrato: si cambian, ninguna firma valida.
 */
export function buildManifest(
  dataId: string,
  requestId: string,
  ts: string
): string {
  return `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
}

/** Separa `ts` y todos los `v1` del header. */
function parseSignatureHeader(header: string): { ts: string; v1: string[] } | null {
  let ts: string | null = null;
  const v1: string[] = [];

  for (const part of header.split(",")) {
    const separator = part.indexOf("=");

    if (separator === -1) {
      continue;
    }

    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();

    if (!value) {
      continue;
    }

    if (key === "ts") {
      ts = value;
    } else if (key === "v1") {
      v1.push(value);
    }
  }

  // Sin `ts` numérico no hay manifest posible: un `ts` basura es header
  // malformado, no una firma vieja.
  if (ts === null || !/^\d+$/.test(ts) || v1.length === 0) {
    return null;
  }

  return { ts, v1 };
}

/**
 * ¿La firma corresponde a este request?
 *
 * El orden de los rechazos importa para el diagnóstico: primero las piezas
 * faltantes, después la autenticidad y recién al final la antigüedad. Un
 * request con firma inválida se informa como `mismatch` aunque además esté
 * viejo: "firma rota" y "reintento demorado" no son el mismo incidente y no se
 * quieren ver colapsados en los logs.
 */
export function verifyMercadoPagoSignature(
  input: SignatureInput,
  options: VerifyOptions
): SignatureVerification {
  const header = input.signatureHeader?.trim();

  if (!header) {
    return { valid: false, reason: "missing_header" };
  }

  const parsed = parseSignatureHeader(header);

  if (parsed === null) {
    return { valid: false, reason: "malformed_header" };
  }

  const requestId = input.requestId?.trim() ?? "";
  const dataId = input.dataId ?? "";

  if (!requestId || !dataId.trim()) {
    return { valid: false, reason: "missing_parts" };
  }

  if (!options.secret) {
    return { valid: false, reason: "missing_secret" };
  }

  const expected = createHmac("sha256", options.secret)
    .update(buildManifest(dataId, requestId, parsed.ts))
    .digest();

  // Varios `v1` pueden convivir en el header (rotación de clave): alcanza con
  // que uno coincida. Un candidato con forma inválida se descarta sin comparar
  // y nunca llega a `timingSafeEqual`, que tira si los buffers miden distinto.
  const matched = parsed.v1.some((candidate) => {
    if (!HEX_SHA256.test(candidate)) {
      return false;
    }

    return timingSafeEqual(Buffer.from(candidate, "hex"), expected);
  });

  if (!matched) {
    return { valid: false, reason: "mismatch" };
  }

  if (options.maxAgeSeconds !== undefined) {
    const now = options.now ?? new Date();
    const age = now.getTime() / 1000 - Number(parsed.ts);

    if (age > options.maxAgeSeconds) {
      return { valid: false, reason: "stale" };
    }
  }

  return { valid: true };
}
