/**
 * Contrato provider-agnóstico del drenaje de webhooks de facturación.
 *
 * La cola (`BillingWebhookEvent`), el lease, el backoff y la escritura
 * condicional ya son iguales para todas las pasarelas: lo único que cambia por
 * proveedor es **cómo se lee el payload**. Eso es lo que describe este
 * contrato, y `runEvent` elige la implementación por `row.provider`.
 *
 * Sólo tipos: importar este módulo no arrastra prisma ni `process.env`, así que
 * un evento de una pasarela no puede romperse por la config de otra.
 */

import type {
  ApplyResult,
  SubscriptionStore,
} from "./dodo/provision";

/** Lo que el drenaje ya sabe de la fila cuando le pasa el evento al adaptador. */
export interface WebhookApplyArgs {
  /** Usuario dueño del evento, resuelto por `resolveUserId`. */
  userId: string;
  /** `BillingWebhookEvent.eventType` tal como quedó en la fila. */
  eventType: string;
  /** Marca de tiempo del evento según `timestampOf`; `null` si no tiene. */
  timestamp: string | Date | null;
  /** `BillingWebhookEvent.payload` crudo: `unknown` porque viene de la base. */
  payload: unknown;
}

export interface WebhookProviderAdapter {
  /** "dodo" | "mercadopago" — el mismo string que se guarda en BillingWebhookEvent.provider. */
  readonly name: string;
  /**
   * Usuario dueño del evento; `null` si el evento no lo identifica.
   *
   * Puede devolver una promesa: Dodo resuelve el fallback por email contra
   * `User.email` y eso es una lectura de base; Mercado Pago lo saca del payload
   * y responde en el acto. El drenaje siempre hace `await`.
   */
  resolveUserId(payload: unknown): string | null | Promise<string | null>;
  /** Marca de tiempo propia del evento, o `null`. */
  timestampOf(payload: unknown): string | Date | null;
  /** Aplica el evento al store. Nunca lanza por un evento inválido. */
  apply(
    args: WebhookApplyArgs,
    store: SubscriptionStore,
    now: Date
  ): Promise<ApplyResult>;
}
