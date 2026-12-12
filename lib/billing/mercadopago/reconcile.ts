/**
 * Reconciliación de la suscripción con el estado real de Mercado Pago.
 *
 * Mercado Pago **no entrega webhooks** en esta app, así que el único cierre
 * confiable del circuito es preguntarle a MP el estado de la suscripción y
 * aplicar esa respuesta **por el mismo camino** que usa el drenaje de la cola.
 * Corre en dos disparadores: la vuelta del checkout
 * (`app/api/mercadopago/reconcile/route.ts`) y el barrido periódico de las
 * suscripciones que quedaron `pending` (ver `sweep.ts`).
 *
 * La consulta es **por usuario**: `GET /preapproval/search?external_reference=`.
 * Para MP la identidad del dueño es `external_reference`, no el id del
 * preapproval; un usuario puede tener varios preapprovals (checkouts repetidos)
 * y el que manda es el que la API reporte como autorizado. El `externalId`
 * guardado es sólo una pista: consultar por id dejaba sin plan a quien pagaba
 * el primer checkout después de abrir un segundo (la fila apuntaba al
 * abandonado).
 *
 * Orquestación pura: todo entra inyectado (usuario, provider, store, token,
 * `fetch` y `now`). Sin red propia, sin prisma, sin `process.env` y sin logs:
 * así se prueba entera con un store en memoria.
 *
 * Nunca lanza por un fallo de MP: un `fetch` caído o un `401` se informan como
 * `unavailable` y no se escribe nada. Un comprador que vuelve de un checkout
 * abandonado nunca deja la suscripción a medio escribir.
 */

import {
  applyEventToStore,
  type SubscriptionStore,
} from "@/lib/billing/dodo/provision";
import {
  searchPreapprovalsByExternalReference,
  type PreapprovalFailureReason,
  type PreapprovalSnapshot,
} from "./client";
import { MERCADOPAGO_PROVIDER } from "./events";
import { mercadoPagoStrategy } from "./provision";

/** Tipo de evento con el que MP habla de un preapproval. */
const PREAPPROVAL_EVENT_TYPE = "subscription_preapproval";

export interface ReconcileDeps {
  /** Usuario dueño de la suscripción; es además su `external_reference` en MP. */
  userId: string;
  /** Provider guardado en Subscription.provider. */
  provider: string | null;
  store: SubscriptionStore;
  /** De ./env, ya validada por el llamador. */
  accessToken: string;
  fetchImpl?: typeof fetch;
  now: Date;
}

export type ReconcileResult =
  | { status: "skipped"; reason: "not_mercadopago" }
  | { status: "unavailable"; reason: PreapprovalFailureReason }
  | { status: "applied" }
  | { status: "no_change"; reason: string };

/**
 * El preapproval que representa la suscripción del usuario.
 *
 * Gana el primero **autorizado** (es el único status que otorga acceso), si no
 * hay ninguno el primero **pending** (pago en curso), y si tampoco hay, el
 * primero de la lista (la búsqueda viene más reciente primero). Los checkouts
 * abandonados quedan así por debajo del que se pagó, sin importar cuál se abrió
 * último.
 */
function pickPreapproval(
  preapprovals: PreapprovalSnapshot[]
): PreapprovalSnapshot | null {
  const authorized = preapprovals.find(
    (preapproval) => preapproval.status === "authorized"
  );

  if (authorized !== undefined) {
    return authorized;
  }

  const pending = preapprovals.find(
    (preapproval) => preapproval.status === "pending"
  );

  if (pending !== undefined) {
    return pending;
  }

  return preapprovals[0] ?? null;
}

/**
 * Busca los preapprovals del usuario en MP y aplica el que corresponde.
 *
 * El orden importa: primero se descarta lo que no es de MP (no se gasta un
 * request), después se consulta la API y sólo con una respuesta usable se
 * escribe. El `reason` de un `no_change` es `no_preapprovals` o el `outcome`
 * del reducer (`stale`, `ignored`, `unresolved`) o el motivo del conflicto de
 * escritura, tal como lo devolvió la orquestación.
 */
export async function reconcileMercadoPagoPreapproval(
  deps: ReconcileDeps
): Promise<ReconcileResult> {
  if (deps.provider !== MERCADOPAGO_PROVIDER) {
    return { status: "skipped", reason: "not_mercadopago" };
  }

  const search = await searchPreapprovalsByExternalReference(deps.userId, {
    accessToken: deps.accessToken,
    fetchImpl: deps.fetchImpl,
  });

  if (!search.ok) {
    // MP no confirmó nada: la suscripción guardada queda intacta.
    return { status: "unavailable", reason: search.reason };
  }

  const candidate = pickPreapproval(search.preapprovals);

  if (candidate === null) {
    // El usuario no tiene ningún preapproval: no hay nada que aplicar ni que
    // corregir, así que tampoco se escribe.
    return { status: "no_change", reason: "no_preapprovals" };
  }

  const result = await applyEventToStore(
    {
      eventType: PREAPPROVAL_EVENT_TYPE,
      timestamp: deps.now,
      userId: deps.userId,
      payload: { data: { snapshot: candidate } },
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
