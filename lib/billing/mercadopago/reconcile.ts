/**
 * Reconciliación de la suscripción al volver del checkout de Mercado Pago.
 *
 * Mercado Pago **no entrega webhooks** en esta app, así que el único cierre
 * confiable del circuito es preguntarle a MP el estado del preapproval cuando
 * el comprador vuelve del checkout (`GET /preapproval/{id}`) y aplicar esa
 * respuesta **por el mismo camino** que usa el drenaje de la cola.
 *
 * Orquestación pura: todo entra inyectado (preapproval guardado, usuario,
 * store, token, `fetch` y `now`). Sin red propia, sin prisma, sin
 * `process.env` y sin logs: así se prueba entera con un store en memoria.
 *
 * Nunca lanza por un fallo de MP: un `fetch` caído o un `404` se informan como
 * `unavailable` y no se escribe nada. Un comprador que vuelve de un checkout
 * abandonado nunca deja la suscripción a medio escribir.
 */

import {
  applyEventToStore,
  type SubscriptionStore,
} from "@/lib/billing/dodo/provision";
import {
  fetchPreapproval,
  type PreapprovalFailureReason,
} from "./client";
import { MERCADOPAGO_PROVIDER } from "./events";
import { mercadoPagoStrategy } from "./provision";

/** Tipo de evento con el que MP habla de un preapproval. */
const PREAPPROVAL_EVENT_TYPE = "subscription_preapproval";

export interface ReconcileDeps {
  /** Preapproval id guardado en Subscription.externalId. */
  externalId: string | null;
  /** Provider guardado en Subscription.provider. */
  provider: string | null;
  userId: string;
  store: SubscriptionStore;
  /** De ./env, ya validada por el llamador. */
  accessToken: string;
  fetchImpl?: typeof fetch;
  now: Date;
}

export type ReconcileResult =
  | { status: "skipped"; reason: "not_mercadopago" | "missing_external_id" }
  | { status: "unavailable"; reason: PreapprovalFailureReason }
  | { status: "applied" }
  | { status: "no_change"; reason: string };

/**
 * Consulta el preapproval en MP y lo aplica con la estrategia de MP.
 *
 * El orden importa: primero se descarta lo que no es de MP (sin `provider` ni
 * `externalId` no hay nada que preguntar, y no se gasta un request), después
 * se lee la API y sólo con una respuesta usable se escribe. El `reason` de un
 * `no_change` es el `outcome` del reducer (`stale`, `ignored`, `unresolved`) o
 * el motivo del conflicto de escritura, tal como lo devolvió la orquestación.
 */
export async function reconcileMercadoPagoPreapproval(
  deps: ReconcileDeps
): Promise<ReconcileResult> {
  if (deps.provider !== MERCADOPAGO_PROVIDER) {
    return { status: "skipped", reason: "not_mercadopago" };
  }

  const externalId = deps.externalId?.trim() ?? "";

  if (!externalId) {
    return { status: "skipped", reason: "missing_external_id" };
  }

  const lookup = await fetchPreapproval(externalId, {
    accessToken: deps.accessToken,
    fetchImpl: deps.fetchImpl,
  });

  if (!lookup.ok) {
    // MP no confirmó nada: la suscripción guardada queda intacta.
    return { status: "unavailable", reason: lookup.reason };
  }

  const result = await applyEventToStore(
    {
      eventType: PREAPPROVAL_EVENT_TYPE,
      timestamp: deps.now,
      userId: deps.userId,
      payload: { data: { snapshot: lookup.preapproval } },
    },
    deps.store,
    deps.now,
    { strategy: mercadoPagoStrategy }
  );

  if (result.outcome === "applied") {
    return { status: "applied" };
  }

  return { status: "no_change", reason: result.reason ?? result.outcome };
}
