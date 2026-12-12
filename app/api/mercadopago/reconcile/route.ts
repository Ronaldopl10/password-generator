import { NextRequest, NextResponse } from "next/server";

import { prismaSubscriptionStore } from "@/lib/billing/dodo/provision-prisma";
import {
  MercadoPagoConfigError,
  readMercadoPagoConfig,
} from "@/lib/billing/mercadopago/env";
import { reconcileMercadoPagoPreapproval } from "@/lib/billing/mercadopago/reconcile";
import { getSession } from "@/lib/get-session";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Vuelta del checkout de Mercado Pago.
 *
 * Mercado Pago **no entrega webhooks** en esta app, así que el cierre del
 * circuito es este retorno: MP redirige el **navegador** del comprador al
 * `back_url`, por eso el método es `GET` y no una API JSON. Acá se pregunta el
 * estado del preapproval por API (`GET /preapproval/{id}`) y se aplica por el
 * mismo camino que el drenaje de la cola; la decisión vive en
 * `lib/billing/mercadopago/reconcile.ts`.
 *
 * Es un retorno de usuario, no una API: pase lo que pase se redirige, para que
 * un fallo de MP nunca deje al comprador en una pantalla de error. Nunca se
 * loguean el token, el snapshot completo ni datos de la suscripción: sólo los
 * issues de configuración y el resultado tipado.
 */

const LOG_PREFIX = "[mercadopago reconcile]";

function backHome(req: NextRequest): NextResponse {
  return NextResponse.redirect(new URL("/", req.url));
}

export async function GET(req: NextRequest) {
  const session = await getSession();
  const userId = session?.user?.id;

  if (!userId) {
    return NextResponse.redirect(new URL("/login", req.url));
  }

  let subscription: { provider: string | null; externalId: string | null } | null;

  try {
    subscription = await prisma.subscription.findUnique({
      where: { userId },
      select: { provider: true, externalId: true },
    });
  } catch (error) {
    console.error(`${LOG_PREFIX} could not read subscription`, {
      reason: error instanceof Error ? error.name : "unknown",
    });
    return backHome(req);
  }

  if (subscription === null) {
    // Sin fila de suscripción no hay preapproval que preguntar.
    return backHome(req);
  }

  if (!subscription.externalId?.trim()) {
    // Con fila pero sin preapproval guardado tampoco hay nada que consultar:
    // la identidad la escribe el checkout (`create-preference`).
    return backHome(req);
  }

  let config: ReturnType<typeof readMercadoPagoConfig>;

  try {
    config = readMercadoPagoConfig();
  } catch (error) {
    if (error instanceof MercadoPagoConfigError) {
      // Nunca se loguean valores de variables: sólo las que faltan o están mal.
      console.error(`${LOG_PREFIX} Mercado Pago is not configured`, {
        issues: error.issues,
      });
      return backHome(req);
    }

    console.error(`${LOG_PREFIX} could not read configuration`, {
      reason: error instanceof Error ? error.name : "unknown",
    });
    return backHome(req);
  }

  try {
    const result = await reconcileMercadoPagoPreapproval({
      externalId: subscription.externalId,
      provider: subscription.provider,
      userId,
      store: prismaSubscriptionStore,
      accessToken: config.accessToken,
      now: new Date(),
    });

    // El resultado es un enum tipado: ni el snapshot ni la fila entran al log.
    console.info(`${LOG_PREFIX} reconciled`, {
      status: result.status,
      reason: "reason" in result ? result.reason : null,
    });
  } catch (error) {
    // Un fallo inesperado del store tampoco puede romper la vuelta al sitio.
    console.error(`${LOG_PREFIX} reconciliation failed`, {
      reason: error instanceof Error ? error.name : "unknown",
    });
  }

  return backHome(req);
}
