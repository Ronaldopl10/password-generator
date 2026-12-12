# IronKey — cerrar el webhook de Mercado Pago

Producción: `iron-key.vercel.app` con usuarios y contraseñas reales en Neon.
Se desbloquea con credenciales de MP de **producción** activadas (Engram #1221),
lo que convierte la firma sin validar en un agujero activo, no en deuda teórica.

## Specs

- **S1.** El owner elige esta tarea como primera: «Cerrar el webhook de MP primero».
- **S2.** «recuerda *SIEMPRE* ya tenemos usuarios REALES.» Consecuencias: ninguna
  escritura puede degradar, duplicar ni perder suscripciones existentes; los
  cambios son aditivos; antes se toma backup y al cerrar se prueba la no
  escritura; los tests nunca conectan a la base (el `.env` local apunta a
  producción).
- **S3.** Un webhook no puede aplicar un evento que no esté verificado: hoy un
  `POST` anónimo a `/api/webhooks/mercadopago?topic=preapproval` con
  `{"status":"authorized","external_reference":"<userId>","reason":"starter"}`
  asigna un plan pago.
- **S4.** Los datos los da la pasarela, nunca el request: el body es input del
  atacante.
- **S5.** Un paso por vez, esperando confirmación antes del siguiente (preferencia
  permanente del owner, Engram #1198).
- **S6.** Sin cambios de esquema: `BillingWebhookEvent` y `Subscription.provider`
  ya existen (migración `20261122000000_dodo_billing`). La base no se toca.

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|----|-------|-------|------|--------|
| T1 | S5 | Este documento + mirror en Engram + todo visible | `odd/tasks/` | — |
| T2 | S3, S4 | RED→GREEN de la firma `x-signature` (HMAC-SHA256, `timingSafeEqual`) | `lib/billing/mercadopago/signature.ts` | — |
| T3 | S3 | RED→GREEN de la config de MP (`MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`) con todos los issues juntos | `lib/billing/mercadopago/env.ts` | — |
| T4 | S4 | RED→GREEN del re-fetch a la API de MP (`GET /preapproval/{id}`) con `fetch` inyectado | `lib/billing/mercadopago/client.ts` | — |
| T5 | S4 | RED→GREEN del reducer MP: preapproval → `CurrentState` (mismo shape que Dodo) | `lib/billing/mercadopago/events.ts` | — |
| T6 | S2 | Seam provider-agnóstico: `WebhookProvider` + dispatch en `runEvent`; los 126 tests de Dodo siguen verdes | `lib/billing/dodo/provision-prisma.ts`, `lib/billing/webhook-provider.ts` | — |
| T7 | S1, S3 | Reescribir el webhook: cuerpo crudo → firma → re-fetch → cola → `200`; modo sombra antes de `401` | `app/api/webhooks/mercadopago/route.ts` | — |
| T8 | S4 | Docs: sacar la limitación de firma del README | `README.md` | — |
| T9 | S2 | Backup fresco + verificación independiente + prueba de no escritura | — | — |

### Decisiones de diseño (a confirmar antes de T7)

1. **La firma no alcanza.** El body lo controla el atacante, así que firmar no
   convierte el contenido en verdad. Puerta 1: `x-signature` (`ts`, `v1`) +
   `x-request-id` → HMAC-SHA256 con la clave secreta del webhook. Puerta 2: se
   relee el preapproval por API y **esa** respuesta es la que se aplica.
2. **Modo sombra, no flip a ciegas.** `MP_WEBHOOK_ENFORCE` apagado: un evento con
   firma inválida se persiste como `ignored` con `lastError`, **nunca se aplica**
   y responde `200`. Encendido: `401` sin persistir. Nunca hay ventana en la que
   datos sin verificar escriban en `Subscription`.
3. **Se reusa el pipeline entero.** Cola `BillingWebhookEvent`, leases de 2 min,
   backoff 60s/5m/15m/60m/6h, 5 intentos, CAS sobre `lastEventAt` y drenaje
   autenticado ya son provider-agnósticos: `runEvent` no lee `row.provider`.
   Se parametrizan los dos puntos Dodo-específicos (`resolveUserId`, reducer)
   en lugar de duplicar 200 líneas.
4. **Mapeo de plan, deuda consciente.** Se resuelve por `reason` **de la respuesta
   de MP** (no del body) más validación del monto. El arreglo definitivo es mapear
   `preapproval_plan_id` contra planes fijos; queda como unidad aparte.
   Aclaración verificada (4-dic): los **«Planes de suscripción»** del panel de la
   cuenta (`mercadopago.com.co/subscription-plans`) son el producto *sin
   integración* — un link para compartir, sin `external_reference` ni webhook
   utilizable. Lo que necesita el whitelist es `preapproval_plan` por **API**
   (`POST /preapproval_plan`), que además mueve monto y frecuencia del checkout
   al plan. No se hace en esta unidad.
5. **Estado real en MP (MCP, 4-dic).** Ambas apps existen y están homologadas; la
   de IronKey es AppID `2343275802413190`, nombre todavía **«PassGen»**,
   `Product: Suscripciones` → confirma que el código acierta con `preapproval`
   (cierra la duda abierta en Engram #1221). `notifications_history` devuelve
   **cero webhooks configurados**: MP nunca llamó a la ruta. El agujero es
   alcanzable por cualquiera porque la URL es pública, no porque MP la use.

## Log

**L1** (4-dic-2026, pedido original, verbatim):

> 1. Busca en engram -> #1221
> 2. ¿qué hay que hacer? recuerda *SIEMPRE* ya tenemos usuarios REALES.
> 3. Ok, entonces hay que hacer eso, pero ¿cómo?
> 4. ¿cómo hacemos para agregar la opción de pagar anual? como ya lo tengo en https://provechio.ronaldopl.com/precios o como está en páginas como https://www.minimax.io/m-plan y demás que también lo manejan así.

**L2** (4-dic-2026, decisiones del owner sobre el arranque, verbatim):

> 1. Cerrar el webhook de MP primero
> 2. Sí, leelo (solo lectura)

Consecuencia: el plan anual (punto 4) queda **fuera de alcance** de este
documento y será su propia unidad; el permiso de lectura sobre el repo de
Provechio (`/home/ronaldo/Documents/Code/Studying/Projects/provechio`) queda
anotado para cuando se aborde.

**L3** (4-dic-2026, verbatim):

> Antes respondé ¿cuál es mejor, A o B?
> Porque en mercado pago no encontré donde crear o hacer los planes. ¿puedes usar el MCP de Mercado Pago? […] Creo que ya lo tenemos.
>
> También, ¿recuerdas que en sesiones anteriores (creo que justo configurando dodo) te dije como trabajar cuando nos toque hacer pasos a pasos? osea que si yo debo hacer algo indicame el paso y espera por mi respuesta para así si es efectivo continuar al otro paso ¿recuerdas (engram)?

**L6** (cierre, 11-dic-2026)

- Reconciliación **verificada en producción**: `Subscription` de la cuenta nueva quedó con `provider=mercadopago`, `externalId=c4969ffa…`, `status=pending`; al abrir `/api/mercadopago/reconcile` el `updatedAt` saltó de `01:38:35.991` a `01:40:55.814`, o sea que consultó la API y aplicó la respuesta.
- **Hallazgo de raíz**: el mapeo por `reason` dejaba TODA suscripción de MP en `unresolved`. Ahora se resuelve por monto/moneda (`12600 COP`→starter, `41960 COP`→pro). Sin esto, MP nunca habría provisionado, ni con webhooks funcionando.
- **Corrección final**: `MP_BACK_URL` tenía prioridad sobre la URL del reconciliador; si estaba cargada en Vercel el navegador volvía a otra ruta y nadie reconciliaba. Ahora el `back_url` se arma siempre desde `APP_URL` + `/api/mercadopago/reconcile` y `MP_BACK_URL` quedó sin uso.
- Pendiente: el otorgamiento del plan con un preapproval `authorized` real (cubierto por test, no por un pago en vivo) y el bug de `env.ts` (los tokens de prueba de MP también empiezan con `APP_USR-`).

**L5** (11-dic-2026, verbatim): *«Pero, pero, peroooo ¿cómo que ocultar el botón de pago, de mercado pago? sí lo necesitamos.»*

Consecuencia: **el botón de MP NO se oculta.** Se agrega una unidad nueva: reconciliación al volver del checkout (`GET /preapproval/{id}`), porque MP **no entrega webhooks** en esta app (verificado: cero peticiones en Request Logs con una suscripción de sandbox autorizada y el simulador devolviendo 502 sin llegar al borde).

**L4** (4-dic-2026, corrección de orden, decidida al cerrar T6):

> Se invierte T7/T8: **primero se reescribe la ruta, después se registra el
> webhook en MP.** Registrar antes apuntaría los eventos reales de MP a la
> ruta sin verificación, que es justo la que estamos arreglando. Nuevo orden de
> ejecución: T8 (ruta, modo sombra) → T7 (save_webhook vía MCP) → T9 (cierre).

Consecuencia: se confirma la preferencia #1198 (un paso por vez) como regla de
entrega de esta unidad; el registro del webhook en MP (`save_webhook` del MCP)
pasa a ser un paso propio que necesita OK del owner; la creación de
`preapproval_plan` queda fuera de alcance.

## Pendientes (para retomar, no bloquean)

Sesión del 11-dic-2026. Commits: `a93f090` (webhook + seam), `f837b88` (reconciliación + mapeo por monto), `a213828` (back_url + README), `8baa62b` (barrido), `6434e8a` (H1 + H2 del verificador).

### 1. Segunda pasada del verificador
La primera pasada **rechazó** el trabajo con dos hallazgos altos (H1 identidad pisada, H2 escritura sin sesión), ambos corregidos y desplegados en `6434e8a`. Falta confirmar con una pasada nueva sobre ese commit, con `Risk: item 2 + item 3`.
Qué debe mirar: que el reconciliador no dependa de ningún id guardado, que `create-preference` resuelva el usuario por sesión, y que el reducer no haya quedado sin guardia equivalente a la eliminada.

### 2. Advisories del verificador (bajos, documentados, sin arreglar)
- **H3** — el modo sombra no deja rastro durable: `decideMercadoPagoWebhook` devuelve `row: null` al fallar la firma, así que la rama de persistencia de cuarentena es inalcanzable y encender `MP_WEBHOOK_ENFORCE` no tendría baseline observable en la base (solo `console.warn`).
- **H4** — un evento MP `pending` sobre una fila con `provider IS NULL` libera `checkoutLockUntil` de Dodo (`lib/billing/dodo/provision-prisma.ts` en `upsertFromWebhook`): ventana de 60 s, requiere el `userId`.
- **H5** — `app/api/mercadopago/create-preference/route.ts` lee `MP_ACCESS_TOKEN` directo del módulo en vez de usar `readMercadoPagoConfig`; un token mal formado se descubre al llamar a MP. Pre-existente.

### 3. Verificar el otorgamiento con un pago real
Único eslabón no ejercitado en vivo (cubierto por tests). Bloqueado por plata.
Camino barato: bajar temporalmente `PLAN_PRICES.starter` a `1000` COP `+` agregar `"1000": "starter"` en `MERCADOPAGO_PLAN_BY_AMOUNT`, deployar, pagar **1.000 COP (~US$0.25)**, verificar que la `Subscription` quede `status active` con `planId` de starter, y revertir las dos líneas con otro deploy. Después cancelar la suscripción desde **Tus suscripciones** en MP.

### Aprendizajes de MP que costaron tiempo
- **No hay API de cupones** (`/v1/coupons`, `/coupons`, `/v1/discounts` → 404) ni sección de cupones en la cuenta ni en el panel de developers. La receta de cupón 100% de Dodo **no existe** en MP.
- **MP no entrega webhooks en esta app**: ni el simulador (502 sin llegar al borde, 3/3 intentos) ni una suscripción de sandbox autorizada generaron una sola petición (Request Logs de Vercel vacíos). De ahí la reconciliación y el barrido.
- **`subscription_preapproval` = "vinculación"**, no creación: un preapproval abandonado en `pending` no dispara nada.
- **Credenciales de prueba de MP empiezan con `APP_USR-`**, igual que las de producción. No se distinguen por prefijo; se detectan con `GET /users/me` → `tags: ["test_user"]`.
- **Sandbox**: el pagador debe ser otro usuario de prueba ("Payer and collector cannot be the same user"); "Dinero disponible" no sirve para suscripciones (cobro recurrente exige tarjeta); tarjetas de Colombia: MC `5254 1336 7440 3564`, Visa `4013 5406 8274 6260`, débito `4915 1120 5524 6507` (la `5031 7557 3453 0604` es de Argentina).
- **Vercel**: `Runtime Logs` solo muestra invocaciones; para ver un 502 en el borde hay que usar **Request Logs** (`?datasource=legacy-logs`).
