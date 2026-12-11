import { after, NextRequest, NextResponse } from "next/server";

import { Prisma } from "@/generated/prisma";
import { runEvent } from "@/lib/billing/dodo/provision-prisma";
import {
  MercadoPagoConfigError,
  readMercadoPagoConfig,
} from "@/lib/billing/mercadopago/env";
import {
  decideMercadoPagoWebhook,
  type MercadoPagoWebhookRow,
} from "@/lib/billing/mercadopago/webhook";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Webhook de Mercado Pago.
 *
 * Adaptador fino: todo lo que decide vive en
 * `lib/billing/mercadopago/webhook.ts` y se prueba sin I/O. El orden no se
 * negocia (S3): cuerpo crudo → firma → re-lectura por API → cola → `200`. Nunca
 * se procesa un cuerpo sin verificar, nunca se responde 2xx antes de persistir
 * el evento aceptado y nunca se devuelve ni se loguea el cuerpo, la firma, el
 * secreto o el access token.
 *
 * `MP_WEBHOOK_ENFORCE` nace apagado (modo sombra): una firma inválida se guarda
 * como `ignored` con `lastError` y se responde `200`, así el owner ve el tráfico
 * real antes de encender el `401`. Encendido, la firma inválida es `401` y no se
 * persiste nada. En ningún modo un evento sin verificar escribe en
 * `Subscription`.
 */

const LOG_PREFIX = "[mercadopago webhook]";

/** Proveedor de la cola: el mismo string que lee `runEvent` para el dispatch. */
const PROVIDER = "mercadopago";

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
  );
}

/** `MP_WEBHOOK_ENFORCE` encendido sólo con un `true` explícito. */
function readEnforce(): boolean {
  return process.env.MP_WEBHOOK_ENFORCE?.trim().toLowerCase() === "true";
}

/**
 * Payload como columna `Json`.
 *
 * El payload es un objeto de dominio (`PreapprovalSnapshot` es una interfaz, y
 * una interfaz no tiene index signature que satisfaga `InputJsonObject`). Es
 * JSON por construcción: el snapshot sale de un `response.json()` de MP.
 */
function asJsonPayload(
  payload: MercadoPagoWebhookRow["payload"]
): Prisma.InputJsonValue {
  return payload as unknown as Prisma.InputJsonValue;
}

export async function POST(req: NextRequest) {
  // Bytes exactos: `req.text()` conserva el cuerpo tal como lo firmó MP.
  const raw = await req.text();

  const signatureHeader = req.headers.get("x-signature");
  const requestId = req.headers.get("x-request-id");
  // MP manda el recurso en el query string: `data.id` en las notificaciones
  // nuevas, `id` en las viejas.
  const queryDataId =
    req.nextUrl.searchParams.get("data.id") ??
    req.nextUrl.searchParams.get("id");

  let config: ReturnType<typeof readMercadoPagoConfig>;

  try {
    config = readMercadoPagoConfig();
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

    console.error(`${LOG_PREFIX} could not read configuration`, {
      reason: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json({ error: "webhook_error" }, { status: 500 });
  }

  const decision = await decideMercadoPagoWebhook(
    { rawBody: raw, signatureHeader, requestId, queryDataId },
    { config, enforce: readEnforce() }
  );

  if (decision.action === "reject") {
    // El motivo es un enum tipado: ni el header ni el cuerpo entran al log.
    console.warn(`${LOG_PREFIX} rejected`, { reason: decision.reason });
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }

  if (decision.action === "retry") {
    // Nada se persiste: MP reintenta y el evento no se aplica a medias.
    console.warn(`${LOG_PREFIX} retry requested`, { reason: decision.reason });
    return NextResponse.json({ error: decision.reason }, { status: 503 });
  }

  if (decision.action === "quarantine") {
    // Sin fila no hay nada que guardar (no hay snapshot verificado); el `200`
    // evita que MP reintente algo que no se va a poder aplicar nunca.
    console.warn(`${LOG_PREFIX} quarantined`, { reason: decision.reason });

    if (decision.row !== null) {
      try {
        await prisma.billingWebhookEvent.create({
          data: {
            provider: PROVIDER,
            webhookId: decision.row.webhookId,
            eventType: decision.row.eventType,
            payload: asJsonPayload(decision.row.payload),
            status: "ignored",
            lastError: decision.reason,
          },
        });
      } catch (error) {
        // La cuarentena es informativa: si no se puede guardar, se pierde el
        // registro pero la respuesta sigue siendo 200.
        if (!isUniqueViolation(error)) {
          console.error(`${LOG_PREFIX} could not persist quarantine`, {
            webhookId: decision.row.webhookId,
            reason: error instanceof Error ? error.message : "unknown",
          });
        }
      }
    }

    return NextResponse.json({ received: true }, { status: 200 });
  }

  let eventId: string;

  try {
    const created = await prisma.billingWebhookEvent.create({
      data: {
        provider: PROVIDER,
        webhookId: decision.row.webhookId,
        eventType: decision.row.eventType,
        payload: asJsonPayload(decision.row.payload),
      },
    });

    eventId = created.id;
  } catch (error) {
    if (isUniqueViolation(error)) {
      // `webhookId` es la clave de idempotencia: MP puede redeliver el mismo
      // evento y no queremos aplicarlo dos veces.
      return NextResponse.json(
        { received: true, duplicate: true },
        { status: 200 }
      );
    }

    console.error(`${LOG_PREFIX} could not persist event`, {
      webhookId: decision.row.webhookId,
      eventType: decision.row.eventType,
      reason: error instanceof Error ? error.message : "unknown",
    });
    return NextResponse.json({ error: "webhook_storage_failed" }, { status: 500 });
  }

  // Best-effort después de responder: si falla, la fila queda pendiente para el
  // drenaje. Nada de esto puede subir como rechazo de la respuesta.
  after(async () => {
    try {
      await runEvent(eventId);
    } catch (error) {
      console.error(`${LOG_PREFIX} deferred provisioning failed`, {
        eventId,
        reason: error instanceof Error ? error.message : "unknown",
      });
    }
  });

  return NextResponse.json({ received: true }, { status: 200 });
}
