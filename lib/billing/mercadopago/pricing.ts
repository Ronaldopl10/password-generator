/**
 * Mapeo de plan por **monto y moneda** del preapproval de Mercado Pago.
 *
 * El plan no puede salir de `reason`: es texto libre del vendedor (la etiqueta
 * de precio que manda `create-preference`, tipo `"IronKey Starter - $2.99
 * USD/month"`), jamás coincide con el nombre de un plan de la base y deja toda
 * suscripción en `unresolved`. El monto y la moneda sí los fija el checkout.
 *
 * Puro: sin red, sin prisma, sin `process.env` y sin logs.
 */

/** Precio de lista de cada plan, en COP, tal como los manda create-preference. */
export const MERCADOPAGO_PLAN_BY_AMOUNT: Readonly<Record<string, string>> = {
  "12600": "starter",
  "41960": "pro",
};

/** Moneda con la que están fijados los precios de lista. */
const CURRENCY = "COP";

/**
 * Plan local a partir del monto y la moneda del preapproval.
 *
 * Devuelve `null` cuando no hay correspondencia: otra moneda, monto ausente,
 * monto con centavos o un monto que no es de la lista. Un monto desconocido
 * nunca cae a un plan por defecto: adivinar sería cobrar un plan que el
 * comprador no eligió.
 *
 * La clave del mapa es el monto sin decimales, así `12600` y `12600.0` dan lo
 * mismo (un punto flotante no cambia el entero de estos precios).
 */
export function planNameForAmount(
  amount: number | null,
  currency: string | null
): string | null {
  if (currency === null || currency.trim().toUpperCase() !== CURRENCY) {
    return null;
  }

  if (amount === null || !Number.isInteger(amount)) {
    return null;
  }

  return MERCADOPAGO_PLAN_BY_AMOUNT[String(amount)] ?? null;
}
