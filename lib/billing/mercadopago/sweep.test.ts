import { describe, expect, it } from "vitest";

import type { ReconcileResult } from "@/lib/billing/mercadopago/reconcile";
import {
  DEFAULT_SWEEP_LIMIT,
  sweepPendingMercadoPago,
  type SweepCandidate,
  type SweepDeps,
} from "@/lib/billing/mercadopago/sweep";

/**
 * Barrido de suscripciones de Mercado Pago que quedaron `pending`.
 *
 * La reconciliación normal corre cuando el navegador del comprador vuelve del
 * checkout; si cierra el navegador, esa suscripción queda `pending` para
 * siempre. El barrido la retoma sin depender del navegador.
 *
 * Todo se ejercita con deps falsas: ningún test toca prisma, la red ni la hora
 * real. Lo que se observa es el conteo devuelto y qué candidatos se
 * reconciliaron, en qué orden.
 */

const NOW = new Date("2026-12-12T12:00:00.000Z");

function candidate(n: number): SweepCandidate {
  return { userId: `user_${n}`, externalId: `preapproval_${n}` };
}

/** Store falso: devuelve lo que diga el test y registra cómo se lo llamó. */
class FakeDeps implements SweepDeps {
  readonly candidates: SweepCandidate[];
  readonly now: Date = NOW;
  readonly findCalls: Array<{ limit: number; now: Date }> = [];
  /** Orden de las reconciliaciones, por `userId`. */
  readonly reconciled: string[] = [];
  private readonly outcomes: Map<string, ReconcileResult | "throw">;

  constructor(
    candidates: SweepCandidate[],
    outcomes: Record<string, ReconcileResult | "throw"> = {}
  ) {
    this.candidates = candidates;
    this.outcomes = new Map(Object.entries(outcomes));
  }

  async findCandidates(limit: number, now: Date): Promise<SweepCandidate[]> {
    this.findCalls.push({ limit, now });

    return [...this.candidates];
  }

  async reconcile(c: SweepCandidate): Promise<ReconcileResult> {
    this.reconciled.push(c.userId);

    const outcome = this.outcomes.get(c.userId) ?? { status: "applied" };

    if (outcome === "throw") {
      throw new Error(`boom:${c.userId}`);
    }

    return outcome;
  }
}

describe("sweepPendingMercadoPago: conteos", () => {
  it("cuenta applied, skipped y failed según el resultado de cada candidato", async () => {
    const deps = new FakeDeps(
      [candidate(1), candidate(2), candidate(3), candidate(4), candidate(5)],
      {
        user_1: { status: "applied" },
        user_2: { status: "skipped", reason: "missing_external_id" },
        user_3: { status: "no_change", reason: "stale" },
        user_4: { status: "unavailable", reason: "network_error" },
        user_5: { status: "applied" },
      }
    );

    const result = await sweepPendingMercadoPago(deps);

    expect(result).toEqual({
      scanned: 5,
      applied: 2,
      skipped: 2,
      failed: 1,
    });
    expect(deps.reconciled).toEqual([
      "user_1",
      "user_2",
      "user_3",
      "user_4",
      "user_5",
    ]);
  });

  it("cuenta `unavailable` como failed: MP no confirmó el estado", async () => {
    const deps = new FakeDeps([candidate(1)], {
      user_1: { status: "unavailable", reason: "not_found" },
    });

    const result = await sweepPendingMercadoPago(deps);

    expect(result).toEqual({ scanned: 1, applied: 0, skipped: 0, failed: 1 });
  });
});

describe("sweepPendingMercadoPago: nunca lanza", () => {
  it("un reconcile que tira cuenta failed y sigue con el siguiente", async () => {
    const deps = new FakeDeps(
      [candidate(1), candidate(2), candidate(3)],
      {
        user_1: { status: "applied" },
        user_2: "throw",
        user_3: { status: "applied" },
      }
    );

    const result = await sweepPendingMercadoPago(deps);

    expect(result).toEqual({ scanned: 3, applied: 2, skipped: 0, failed: 1 });
    // El fallo de user_2 no corta la corrida: user_3 se reconcilió después.
    expect(deps.reconciled).toEqual(["user_1", "user_2", "user_3"]);
  });
});

describe("sweepPendingMercadoPago: límite", () => {
  it("pide como máximo `limit` candidatos y no reconcilia más que eso", async () => {
    const deps = new FakeDeps(
      [candidate(1), candidate(2), candidate(3), candidate(4), candidate(5)]
    );

    const result = await sweepPendingMercadoPago(deps, 2);

    expect(deps.findCalls).toEqual([{ limit: 2, now: NOW }]);
    expect(deps.reconciled).toEqual(["user_1", "user_2"]);
    expect(result).toEqual({ scanned: 2, applied: 2, skipped: 0, failed: 0 });
  });

  it("sin límite explícito usa el default", async () => {
    const deps = new FakeDeps([candidate(1)]);

    await sweepPendingMercadoPago(deps);

    expect(deps.findCalls).toEqual([{ limit: DEFAULT_SWEEP_LIMIT, now: NOW }]);
  });
});

describe("sweepPendingMercadoPago: sin candidatos", () => {
  it("devuelve todo en cero y no reconcilia nada", async () => {
    const deps = new FakeDeps([]);

    const result = await sweepPendingMercadoPago(deps);

    expect(result).toEqual({ scanned: 0, applied: 0, skipped: 0, failed: 0 });
    expect(deps.reconciled).toHaveLength(0);
    expect(deps.findCalls).toHaveLength(1);
  });
});
