/**
 * Adaptador de Mercado Pago para el drenaje de `BillingWebhookEvent`.
 *
 * El payload que deja la ruta de MP en la cola es
 * `{ snapshot: PreapprovalSnapshot, eventDate?: string | null }`, donde el
 * snapshot es la respuesta **releída por API** (`GET /preapproval/{id}`, ver
 * `client.ts`), nunca el body del webhook. Por eso el drenaje no hace red: todo
 * lo que hay que aplicar ya está en la fila.
 *
 * El payload llega `unknown` porque viene de una columna `Json`, así que todo
 * se lee con guardas y se falla cerrado: si no es un objeto con un snapshot
 * usable, el evento se descarta (`ignored`) sin escribir nada.
 *
 * Sin red, sin prisma, sin `process.env` y sin logs.
 */

import {
  applyEventToStore,
  type ApplyResult,
  type ApplyStrategy,
  type EventInput,
  type SubscriptionStore,
} from "@/lib/billing/dodo/provision";
import type { CurrentState, ReduceResult } from "@/lib/billing/dodo/events";
import type { PreapprovalSnapshot } from "@/lib/billing/mercadopago/client";
import { MERCADOPAGO_PROVIDER, reduceMercadoPagoEvent } from "./events";
import { planNameForAmount } from "./pricing";
import type {
  WebhookApplyArgs,
  WebhookProviderAdapter,
} from "@/lib/billing/webhook-provider";

export { MERCADOPAGO_PROVIDER };

/** Un objeto JSON por clave; `null` para todo lo demás (arrays incluidos). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** String con contenido, ya recortado; `null` si está vacío o no es string. */
function nonEmptyString(value: unknown): string | null {
  const text = stringOrNull(value)?.trim() ?? "";

  return text ? text : null;
}

/**
 * Snapshot usable: objeto con `id` y `status` como strings no vacíos.
 *
 * Todo lo demás se normaliza campo por campo, así un payload manipulado no
 * introduce tipos raros en el reducer. Sin `id` o `status` no hay snapshot: el
 * evento no identifica nada y se descarta.
 */
function asSnapshot(value: unknown): PreapprovalSnapshot | null {
  if (!isRecord(value)) {
    return null;
  }

  const id = nonEmptyString(value.id);
  const status = nonEmptyString(value.status);

  if (id === null || status === null) {
    return null;
  }

  return {
    id,
    status,
    externalReference: stringOrNull(value.externalReference),
    reason: stringOrNull(value.reason),
    preapprovalPlanId: stringOrNull(value.preapprovalPlanId),
    transactionAmount: numberOrNull(value.transactionAmount),
    currencyId: stringOrNull(value.currencyId),
    frequency: numberOrNull(value.frequency),
    frequencyType: stringOrNull(value.frequencyType),
    nextBillingDate: stringOrNull(value.nextBillingDate),
  };
}

/** Snapshot guardado en `payload.snapshot`, o `null` si el payload no sirve. */
function snapshotOf(payload: unknown): PreapprovalSnapshot | null {
  return isRecord(payload) ? asSnapshot(payload.snapshot) : null;
}

/** Fecha del webhook tal como la guardó la ruta, o `null`. */
function eventDateOf(payload: unknown): string | null {
  return isRecord(payload) ? nonEmptyString(payload.eventDate) : null;
}

/**
 * Nombre de plan que sugiere el snapshot: se resuelve por **monto y moneda**
 * del preapproval, que los fija nuestro checkout.
 *
 * `reason` no se usa para nada: es texto libre del vendedor (la etiqueta de
 * precio) y nunca coincide con un plan de la base, así que mapear por ahí deja
toda suscripción en `unresolved`.
 */
function planNameFromPayload(
  data: Record<string, unknown> | null
): string | null {
  const snapshot = snapshotOf(data);

  if (snapshot === null) {
    return null;
  }

  return planNameForAmount(snapshot.transactionAmount, snapshot.currencyId);
}

/** `string` / `Date` → `Date` válida; cualquier otra cosa (o inválida) → `null`. */
function parseTimestamp(value: string | Date | null): Date | null {
  if (value === null) {
    return null;
  }

  const parsed = value instanceof Date ? value : new Date(value);

  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Reducer de MP, tipado como el de cualquier pasarela. */
function reduce(
  event: {
    type: string;
    timestamp: string | Date | null;
    data: Record<string, unknown> | null;
    planName: string | null;
  },
  current: CurrentState,
  now: Date,
  resolvePlanId: (planName: string) => string | null
): ReduceResult {
  const snapshot = snapshotOf(event.data);

  if (snapshot === null) {
    return { outcome: "ignored" };
  }

  return reduceMercadoPagoEvent(
    {
      eventType: event.type,
      timestamp: parseTimestamp(event.timestamp),
      snapshot,
      planName: event.planName,
    },
    current,
    now,
    resolvePlanId
  );
}

/** Piezas propias de Mercado Pago: plan desde el snapshot y reducer de MP. */
export const mercadoPagoStrategy: ApplyStrategy = {
  planNameFromPayload,
  reduce,
};

export const mercadoPagoProvider: WebhookProviderAdapter = {
  name: MERCADOPAGO_PROVIDER,

  resolveUserId(payload: unknown): string | null {
    const snapshot = snapshotOf(payload);

    return snapshot === null ? null : nonEmptyString(snapshot.externalReference);
  },

  timestampOf(payload: unknown): string | Date | null {
    return eventDateOf(payload);
  },

  async apply(
    args: WebhookApplyArgs,
    store: SubscriptionStore,
    now: Date
  ): Promise<ApplyResult> {
    const snapshot = snapshotOf(args.payload);

    if (snapshot === null) {
      // Fail closed: sin snapshot releído por API no hay nada que aplicar.
      return { outcome: "ignored" };
    }

    const input: EventInput = {
      eventType: args.eventType,
      // `EventInput.timestamp` no admite `null` en su tipo; el reducer de MP
      // recibe el `null` igual y lo resuelve a "sin marca de tiempo".
      timestamp: args.timestamp as string | Date,
      userId: args.userId,
      payload: { type: args.eventType, data: { snapshot } },
    };

    return applyEventToStore(input, store, now, {
      strategy: mercadoPagoStrategy,
    });
  },
};
