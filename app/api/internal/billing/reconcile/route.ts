import { createHash, timingSafeEqual } from "node:crypto";

import { NextRequest, NextResponse } from "next/server";

import { prismaSubscriptionStore } from "@/lib/billing/dodo/provision-prisma";
import {
  MercadoPagoConfigError,
  readMercadoPagoConfig,
  type MercadoPagoConfig,
} from "@/lib/billing/mercadopago/env";
import { MERCADOPAGO_PROVIDER } from "@/lib/billing/mercadopago/events";
import { reconcileMercadoPagoPreapproval } from "@/lib/billing/mercadopago/reconcile";
import {
  sweepPendingMercadoPago,
  type SweepCandidate,
  type SweepDeps,
} from "@/lib/billing/mercadopago/sweep";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Barrido de suscripciones de Mercado Pago que quedaron `pending`.
 *
 * La reconciliación normal corre cuando el **navegador** del comprador vuelve
 * del checkout. Si paga y cierra el navegador sin volver, nadie llama esa ruta
 * y la suscripción queda `pending` sin que el plan se otorgue. Este endpoint es
 * el reloj que la retoma, disparado desde afuera de Vercel (el cron de Hobby
 * corre como mucho una vez por día).
 *
 * Se autentica igual que el drenaje de la cola de Dodo: sin secreto
 * configurado no se ejecuta nada (503, nunca modo abierto).
 *
 * Nunca aplica un evento de un request: el estado lo dicta `GET
 * /preapproval/{id}` de Mercado Pago. Acá sólo hay un `Bearer` y una consulta.
 */

const LOG_PREFIX = "[billing reconcile]";

/** Compara dos strings en tiempo constante, sin filtrar el largo. */
function secretMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();

  return timingSafeEqual(a, b);
}

/** `Authorization: Bearer <secreto>` → el secreto, o `null` si no está. */
function bearerToken(req: NextRequest): string | null {
  const header = req.headers.get("authorization");

  if (!header) {
    return null;
  }

  const match = /^Bearer\s+(\S.*)$/i.exec(header.trim());

  return match === null ? null : match[1].trim();
}

/**
 * Deps reales del barrido: prisma para los candidatos y la reconciliación de
 * siempre para cada uno. La config de MP se lee una sola vez y llega resuelta.
 */
function sweepDeps(config: MercadoPagoConfig, now: Date): SweepDeps {
  return {
    async findCandidates(limit: number): Promise<SweepCandidate[]> {
      const rows = await prisma.subscription.findMany({
        where: {
          provider: MERCADOPAGO_PROVIDER,
          status: "pending",
          externalId: { not: null },
        },
        // Primero lo que lleva más tiempo esperando: un `pending` viejo es el
        // que más chances tiene de ser un pago que nunca se aplicó.
        orderBy: { updatedAt: "asc" },
        take: limit,
        select: { userId: true, externalId: true },
      });

      // El `where` ya excluye los nulos; se descartan igual en el mapeo para
      // que el tipo del candidato sea `string` sin aserciones.
      return rows.flatMap((row) =>
        row.externalId === null
          ? []
          : [{ userId: row.userId, externalId: row.externalId }]
      );
    },

    reconcile(candidate: SweepCandidate) {
      return reconcileMercadoPagoPreapproval({
        // El candidato sale de una fila con `provider` = mercadopago.
        provider: MERCADOPAGO_PROVIDER,
        externalId: candidate.externalId,
        userId: candidate.userId,
        store: prismaSubscriptionStore,
        accessToken: config.accessToken,
        now,
      });
    },

    now,
  };
}

async function handle(req: NextRequest) {
  const secret = (process.env.BILLING_CRON_SECRET ?? "").trim();

  if (!secret) {
    // Sin secreto no hay forma de autenticar: se apaga, no se abre.
    console.error(`${LOG_PREFIX} BILLING_CRON_SECRET is not set`);
    return NextResponse.json(
      { error: "billing_not_configured" },
      { status: 503 }
    );
  }

  const token = bearerToken(req);

  if (token === null || !secretMatches(token, secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    // Se lee una sola vez, antes de iterar: si MP no está configurado no se
    // consulta a MP ni una vez.
    const config = readMercadoPagoConfig();
    const now = new Date();

    const result = await sweepPendingMercadoPago(sweepDeps(config, now));

    // Sólo conteos: ni userIds, ni preapproval ids, ni datos de suscripción.
    console.info(`${LOG_PREFIX} sweep finished`, result);

    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof MercadoPagoConfigError) {
      // Nunca se loguean valores de variables: sólo las que faltan o están mal.
      console.error(`${LOG_PREFIX} Mercado Pago is not configured`, {
        issues: error.issues,
      });
      return NextResponse.json(
        { error: "billing_not_configured" },
        { status: 503 }
      );
    }

    // El detalle queda en el server; el cliente sólo recibe el código.
    console.error(`${LOG_PREFIX} reconcile failed`, {
      reason: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json({ error: "reconcile_failed" }, { status: 500 });
  }
}

/** El cron puede usar cualquiera de los dos: hacen exactamente lo mismo. */
export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
