/**
 * Barrido de suscripciones de Mercado Pago que quedaron `pending`.
 *
 * `reconcileMercadoPagoPreapproval` corre cuando el **navegador** del comprador
 * vuelve del checkout. Si el comprador paga y cierra el navegador sin volver,
 * nadie llama esa ruta y la suscripción queda `pending` para siempre: el plan
 * nunca se otorga aunque el pago esté autorizado.
 *
 * Este barrido cierra ese hueco sin depender del navegador: pide los candidatos
 * (provider `mercadopago`, status `pending`) y los reconcilia contra la API de
 * MP con la misma orquestación de siempre.
 *
 * El candidato es **sólo el usuario**: la identidad de la suscripción en MP es
 * `external_reference`, no el id del preapproval, así que el reconciliador
 * busca todos sus preapprovals y aplica el que la API reporte como autorizado.
 * Por eso una fila sin `externalId` guardado también entra al barrido: ese dato
 * es una pista, y su escritura en el checkout puede fallar sin dejar sin plan a
 * quien pagó.
 *
 * Puro: sin prisma, sin red, sin `process.env` y sin logs. Todo entra inyectado
 * (`findCandidates`, `reconcile`, `now`), así que se prueba con deps falsas.
 *
 * Nunca otorga un plan por su cuenta: lo único que aplica es lo que devuelve la
 * API de Mercado Pago.
 */

import type { ReconcileResult } from "./reconcile";

/**
 * Un candidato a reconciliar: la suscripción `pending` de un usuario.
 *
 * No lleva el preapproval: se resuelve buscando los del usuario en MP.
 */
export interface SweepCandidate {
  userId: string;
}

/** Todo lo que el barrido necesita, inyectado por el llamador. */
export interface SweepDeps {
  /** Hasta `limit` candidatos: provider mercadopago, status pending. */
  findCandidates(limit: number, now: Date): Promise<SweepCandidate[]>;
  /** Reconcilia un candidato; se inyecta para testear sin red ni prisma. */
  reconcile(candidate: SweepCandidate): Promise<ReconcileResult>;
  now: Date;
}

/** Conteos de una corrida, para loguear y responder sin datos de suscripción. */
export interface SweepResult {
  /** Candidatos efectivamente recorridos. */
  scanned: number;
  /** Se aplicó lo que devolvió MP. */
  applied: number;
  /** No había nada nuevo que escribir (`skipped` / `no_change`). */
  skipped: number;
  /** MP no confirmó el estado, o el reconcile tiró. */
  failed: number;
}

/** Cuántas suscripciones revisa una corrida si el llamador no dice otra cosa. */
export const DEFAULT_SWEEP_LIMIT = 20;

/**
 * Reconcilia hasta `limit` suscripciones `pending` de Mercado Pago.
 *
 * Se procesan de a una, en serie: es la misma fila de base por usuario y el
 * pooler es el mismo que atiende el tráfico de producción. Un candidato que
 * falla se cuenta y no corta la corrida; la corrida **no lanza** por un fallo
 * de un candidato (`reconcile` incluido).
 *
 * Una lectura de `findCandidates` que tira sí sube: es un fallo del store, no
 * un candidato roto, y el llamador lo convierte en 500 en vez de responder
 * ceros que parecerían una corrida limpia.
 */
export async function sweepPendingMercadoPago(
  deps: SweepDeps,
  limit: number = DEFAULT_SWEEP_LIMIT
): Promise<SweepResult> {
  const candidates = (
    await deps.findCandidates(limit, deps.now)
  ).slice(0, Math.max(0, limit));

  const result: SweepResult = {
    scanned: 0,
    applied: 0,
    skipped: 0,
    failed: 0,
  };

  for (const candidate of candidates) {
    result.scanned += 1;

    let outcome: ReconcileResult;

    try {
      outcome = await deps.reconcile(candidate);
    } catch {
      // Un candidato roto no puede dejar sin reconciliar a los que siguen.
      result.failed += 1;
      continue;
    }

    switch (outcome.status) {
      case "applied":
        result.applied += 1;
        break;
      case "unavailable":
        // MP no confirmó nada: para el barrido es un fallo, no un "sin cambios".
        result.failed += 1;
        break;
      default:
        result.skipped += 1;
    }
  }

  return result;
}
