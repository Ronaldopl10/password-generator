/**
 * Reducer puro de eventos de Mercado Pago → estado de la suscripción.
 *
 * Sin prisma, sin red, sin `process.env` y sin `Date.now()`: entra el preapproval
 * **releído por API** (ver `client.ts`, nunca el body del webhook), el estado
 * actual, `now` y un resolver de planes; sale la decisión. El shape del estado y
 * del resultado es el de Dodo (`@/lib/billing/dodo/events`), que es lo que la
 * cola y el store de Prisma ya saben persistir: así el pipeline entero se reusa
 * y el reducer es lo único específico de la pasarela.
 *
 * Orden de las reglas (no cambiar): primero el tipo de evento, después la marca
 * de tiempo (un evento que no es más nuevo que el aplicado se descarta), recién
 * ahí el mapeo de status y al final la resolución del plan. Sin plan local no
 * se aplica nada: nunca un id desconocido, nunca un downgrade.
 *
 * Sobre la identidad: para Mercado Pago el dueño de un preapproval es
 * `external_reference` (el usuario), **no** el id del preapproval. Un usuario
 * puede tener varios preapprovals (checkouts repetidos) y el que manda es el
 * que la API reporte como autorizado, así que acá no se descarta un snapshot
 * por traer un id distinto al guardado: el llamador ya lo eligió para este
 * usuario.
 *
 * Invariante de negocio: el acceso se gana **sólo** con `authorized`. Ninguna
 * otra transición lo quita antes de que termine el período pago; una
 * cancelación sólo marca `cancelAtPeriodEnd` y deja que el barrido existente
 * degrade el plan cuando la fecha llegue.
 */

import type { CurrentState, ReduceResult } from "@/lib/billing/dodo/events";
import type { PreapprovalSnapshot } from "./client";

/** Pasarela que origina estas suscripciones. */
export const MERCADOPAGO_PROVIDER = "mercadopago";

/**
 * Tipos de notificación de MP que hablan de un preapproval. Se comparan sin
 * distinguir mayúsculas ni espacios; cualquier otro tipo (un `payment`) no
 * mueve el plan.
 */
const PREAPPROVAL_EVENT_TYPES: readonly string[] = [
  "subscription_preapproval",
  "preapproval",
];

/** Status de MP que cierran la suscripción al fin del período pago. */
const CANCELLING_STATUSES: readonly string[] = ["paused", "cancelled", "finished"];

/** Evento tal como llega después de la firma y del re-fetch a la API. */
export interface MercadoPagoEventInput {
  eventType: string;
  timestamp: Date | null;
  /** Snapshot re-leído de la API. NUNCA el body del webhook. */
  snapshot: PreapprovalSnapshot;
  /** Plan resuelto por el llamador desde `snapshot.reason`. */
  planName: string | null;
}

/** ¿Este tipo de evento habla de un preapproval? */
export function isPreapprovalEvent(eventType: string): boolean {
  const normalized = eventType.trim().toLowerCase();

  return PREAPPROVAL_EVENT_TYPES.includes(normalized);
}

/**
 * `next_billing_date` de MP (ISO) → `Date`, o `null`.
 *
 * Un valor ausente o ilegible se resuelve como `null`: nunca se propaga un
 * `Invalid Date` al estado guardado. No invalida el evento, porque el mapeo
 * decide qué hacer con el período en cada caso.
 */
function parseNextBillingDate(value: string | null): Date | null {
  if (value === null) {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  const parsed = new Date(trimmed);

  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Estado que deja el snapshot, o `null` si el status no se mapea.
 *
 * En todos los casos se adopta la identidad de la suscripción que la API
 * confirma (`provider`, `externalId`) y se corre `lastEventAt`; lo que cambia
 * entre status es el plan y el período. `input.planName` **sólo** se usa en
 * `authorized`: es el único caso que otorga acceso.
 */
function nextStateFor(
  input: MercadoPagoEventInput,
  current: CurrentState,
  now: Date
): CurrentState | null {
  const snapshot = input.snapshot;
  const lastEventAt = input.timestamp ?? now;
  const periodEnd = parseNextBillingDate(snapshot.nextBillingDate);

  const base = {
    provider: MERCADOPAGO_PROVIDER,
    externalId: snapshot.id,
    lastEventAt,
  };

  // Único status que da acceso: activa el plan del llamador (o conserva el
  // actual si el evento no trae plan) y el período lo dice MP.
  if (snapshot.status === "authorized") {
    return {
      ...base,
      planName: input.planName ?? current.planName,
      status: "active",
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
    };
  }

  // Pago en curso: se registra el estado pero el plan no se toca.
  if (snapshot.status === "pending") {
    return {
      ...base,
      planName: current.planName,
      status: "pending",
      currentPeriodEnd: periodEnd ?? current.currentPeriodEnd,
      cancelAtPeriodEnd: false,
    };
  }

  // Pausa, cancelación o fin: se conserva el plan pago hasta que termine el
  // período; el barrido existente es el que degrada cuando la fecha llega.
  if (CANCELLING_STATUSES.includes(snapshot.status)) {
    return {
      ...base,
      planName: current.planName,
      status: "cancelled",
      currentPeriodEnd: periodEnd ?? current.currentPeriodEnd,
      cancelAtPeriodEnd: true,
    };
  }

  return null;
}

/** Igualdad de fechas por instante; `null` sólo es igual a `null`. */
function sameInstant(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }

  return a.getTime() === b.getTime();
}

/** ¿El estado resultante ya es el que está guardado? */
function sameState(a: CurrentState, b: CurrentState): boolean {
  return (
    a.provider === b.provider &&
    a.externalId === b.externalId &&
    a.planName === b.planName &&
    a.status === b.status &&
    a.cancelAtPeriodEnd === b.cancelAtPeriodEnd &&
    sameInstant(a.currentPeriodEnd, b.currentPeriodEnd) &&
    sameInstant(a.lastEventAt, b.lastEventAt)
  );
}

/**
 * Reduce un preapproval al próximo estado parcial.
 *
 * `resolvePlanId` resuelve nombre de plan → id local y devuelve `null` cuando el
 * plan no existe. Se usa sólo para validar que la transición sea aplicable: el
 * reducer no conoce ids y nunca devuelve uno.
 *
 * No muta `current` ni `input`: `next` siempre es un objeto nuevo.
 */
export function reduceMercadoPagoEvent(
  input: MercadoPagoEventInput,
  current: CurrentState,
  now: Date,
  resolvePlanId: (planName: string) => string | null
): ReduceResult {
  // El tipo se mira antes que todo: un evento que no es de preapproval no
  // puede aplicar nada, ni siquiera ser stale.
  if (!isPreapprovalEvent(input.eventType)) {
    return { outcome: "ignored" };
  }

  // Un evento que no es más nuevo que el último aplicado no lo pisa: MP puede
  // reintentar y no queremos que un reintento viejo reescriba el estado.
  if (
    input.timestamp !== null &&
    current.lastEventAt !== null &&
    input.timestamp.getTime() <= current.lastEventAt.getTime()
  ) {
    return { outcome: "stale" };
  }

  // Para Mercado Pago la identidad es `external_reference` (el usuario), no el
  // id del preapproval: un usuario puede tener varios preapprovals por
  // checkouts repetidos y el que manda es el que la API reporte como
  // autorizado. Por eso NO se descarta un snapshot por tener otro id: el
  // llamador (`reconcile.ts`) ya lo eligió para este usuario. Con la guarda
  // anterior, pagar el primer checkout después de abrir el segundo dejaba al
  // comprador sin plan: la fila apuntaba al abandonado y este descarte tiraba
  // el snapshot válido.
  const next = nextStateFor(input, current, now);

  // Status fuera del mapa (`in_process`, etc.): no se inventa una transición.
  if (next === null) {
    return { outcome: "ignored" };
  }

  // Sin nombre de plan, o con un plan que la base no conoce, no se aplica
  // nada: se registra como `unresolved` en vez de degradar el plan vigente.
  if (next.planName === null || resolvePlanId(next.planName) === null) {
    return { outcome: "unresolved" };
  }

  // Si el estado guardado ya es este, no hay nada que escribir: el llamador se
  // ahorra la escritura y el `lastEventAt` no se mueve por un no-evento.
  if (sameState(next, current)) {
    return { outcome: "ignored" };
  }

  return { outcome: "applied", next };
}
