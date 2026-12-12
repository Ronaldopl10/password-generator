import { NextRequest, NextResponse } from "next/server";

import { Prisma } from "@/generated/prisma";
import { applyEventToStore } from "@/lib/billing/dodo/provision";
import { prismaSubscriptionStore } from "@/lib/billing/dodo/provision-prisma";
import { toPreapprovalSnapshot } from "@/lib/billing/mercadopago/client";
import { MERCADOPAGO_PROVIDER } from "@/lib/billing/mercadopago/events";
import { mercadoPagoStrategy } from "@/lib/billing/mercadopago/provision";
import { prisma } from "@/lib/prisma";

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;

/**
 * Deja la identidad del preapproval en la fila de suscripción del usuario.
 *
 * `applyEventToStore` sólo escribe cuando el reducer resuelve un plan, y eso no
 * pasa con el preapproval recién creado (todavía `pending`): sin este write la
 * vuelta del checkout no tendría `externalId` que consultar. Sólo agrega
 * identidad: **no** toca `planId`, `status` ni `lastEventAt` de una fila que ya
 * existe. Sin fila se crea con el plan free, igual que en el registro.
 */
async function persistPreapprovalIdentity(
  userId: string,
  externalId: string
): Promise<void> {
  const updated = await prisma.subscription.updateMany({
    // La identidad sólo se escribe en una fila sin proveedor o que ya es de MP:
    // pisarle `provider`/`externalId` a una suscripción de otra pasarela haría
    // que su reducer la descarte por "suscripción ajena" mientras la paga.
    where: {
      userId,
      OR: [{ provider: null }, { provider: MERCADOPAGO_PROVIDER }],
    },
    data: { provider: MERCADOPAGO_PROVIDER, externalId },
  });

  if (updated.count > 0) {
    return;
  }

  // Con fila y otro proveedor no se toca nada: el checkout de MP sigue igual.
  const existing = await prisma.subscription.findUnique({
    where: { userId },
    select: { id: true },
  });

  if (existing !== null) {
    return;
  }

  // Mismo camino que el resto del módulo para resolver el plan free: no se
  // duplica la consulta ni se inventa un id.
  const freePlanId = await prismaSubscriptionStore.freePlanId();

  if (freePlanId === null) {
    console.warn("[MP] no se pudo guardar el preapproval creado", {
      reason: "missing_free_plan",
    });
    return;
  }

  await prisma.subscription.create({
    data: {
      userId,
      planId: freePlanId,
      status: "active",
      provider: MERCADOPAGO_PROVIDER,
      externalId,
    },
  });
}

export async function POST(req: NextRequest) {
  if (!MP_ACCESS_TOKEN) {
    return NextResponse.json({ error: "No access token" }, { status: 500 });
  }

  const body = await req.json();
  // Espera: { planName: string, userId: string, email: string }
  const { planName, userId, email } = body;

  // Precios en COP equivalentes a USD (1 USD ≈ 4,200 COP — ajusta si cambia el tipo de cambio)
  const PLAN_PRICES: Record<string, { amount: number; label: string }> = {
    starter: { amount: 12600, label: "IronKey Starter - $2.99 USD/month" },  // $2.99 USD
    pro:     { amount: 41960, label: "IronKey Pro+ - $9.99 USD/month" },      // $9.99 USD
  };

  const planData = PLAN_PRICES[planName];
  if (!planData) {
    return NextResponse.json({ error: `Plan '${planName}' no válido` }, { status: 400 });
  }

  // MP_BACK_URL debe ser una URL HTTPS pública válida (requerida por MP)
  // En local usa cualquier URL HTTPS válida como placeholder
  // La vuelta va al reconciliador: MP no entrega webhooks en esta app, así que
  // el estado del preapproval se pregunta cuando el comprador vuelve.
  const backUrl =
    process.env.MP_BACK_URL ||
    (() => {
      const base = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || "";
      return base.startsWith("https://")
        ? `${base}/api/mercadopago/reconcile`
        : undefined;
    })();

  if (!backUrl) {
    return NextResponse.json(
      { error: "MP_BACK_URL no configurada. Agrega una URL HTTPS válida en las variables de entorno." },
      { status: 500 }
    );
  }

  const startDate = new Date();
  startDate.setDate(startDate.getDate() + 1); // empieza mañana

  const preference = {
    reason: planData.label,
    external_reference: userId,
    payer_email: email,
    auto_recurring: {
      frequency: 1,
      frequency_type: "months",
      transaction_amount: planData.amount,
      currency_id: "COP",
      start_date: startDate.toISOString(),
    },
    back_url: backUrl,
  };

  const res = await fetch("https://api.mercadopago.com/preapproval", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
    },
    body: JSON.stringify(preference),
  });

  const data = await res.json();
  if (!res.ok) {
    console.error("[MP preapproval error]", JSON.stringify(data));
    return NextResponse.json(
      { error: data.message || data.error || "Error creando preferencia de pago" },
      { status: 500 }
    );
  }

  // En sandbox MP retorna sandbox_init_point; en producción retorna init_point
  const initPoint = data.sandbox_init_point || data.init_point;
  if (!initPoint) {
    console.error("[MP] Respuesta sin init_point:", JSON.stringify(data));
    return NextResponse.json({ error: "No se obtuvo URL de pago" }, { status: 500 });
  }

  // La respuesta de creación tiene la misma forma que la de lectura: se guarda
  // el preapproval recién creado (`provider` + `externalId`) para que la vuelta
  // del checkout tenga qué reconciliar. Un fallo acá no puede romper la compra:
  // el usuario igual tiene que salir al checkout.
  const snapshot = toPreapprovalSnapshot(data);

  if (snapshot !== null) {
    const now = new Date();

    try {
      await applyEventToStore(
        {
          eventType: "subscription_preapproval",
          timestamp: now,
          userId,
          payload: { data: { snapshot } },
        },
        prismaSubscriptionStore,
        now,
        { strategy: mercadoPagoStrategy }
      );
    } catch (error) {
      console.warn("[MP] no se pudo guardar el preapproval creado", {
        reason: error instanceof Error ? error.name : "unknown",
      });
    }

    try {
      await persistPreapprovalIdentity(userId, snapshot.id);
    } catch (error) {
      // `externalId` es `@unique`: si otro usuario ya lo tiene, se registra el
      // código de Prisma (nunca el valor) y el checkout sigue.
      console.warn("[MP] no se pudo guardar la identidad del preapproval", {
        reason:
          error instanceof Prisma.PrismaClientKnownRequestError
            ? error.code
            : error instanceof Error
              ? error.name
              : "unknown",
      });
    }
  }

  return NextResponse.json({ init_point: initPoint });
}
