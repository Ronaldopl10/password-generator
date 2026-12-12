import { describe, expect, it } from "vitest";

import {
  MERCADOPAGO_PLAN_BY_AMOUNT,
  planNameForAmount,
} from "@/lib/billing/mercadopago/pricing";

/**
 * Mapeo de plan por **monto y moneda** del preapproval.
 *
 * El plan no puede salir de `reason`: es texto libre del vendedor (la etiqueta
 * de precio) y no coincide con ningún nombre de la base. El monto y la moneda,
 * en cambio, los fija el checkout.
 */

describe("MERCADOPAGO_PLAN_BY_AMOUNT", () => {
  it("tiene los precios de lista que manda el checkout", () => {
    expect(MERCADOPAGO_PLAN_BY_AMOUNT).toEqual({
      "12600": "starter",
      "41960": "pro",
    });
  });
});

describe("planNameForAmount", () => {
  it("resuelve starter con el monto de lista en COP", () => {
    expect(planNameForAmount(12600, "COP")).toBe("starter");
  });

  it("resuelve pro con el monto de lista en COP", () => {
    expect(planNameForAmount(41960, "COP")).toBe("pro");
  });

  it("no resuelve nada en otra moneda", () => {
    expect(planNameForAmount(12600, "USD")).toBeNull();
    expect(planNameForAmount(12600, null)).toBeNull();
    expect(planNameForAmount(12600, "   ")).toBeNull();
  });

  it("no resuelve un monto que no está en la lista", () => {
    expect(planNameForAmount(19900, "COP")).toBeNull();
    expect(planNameForAmount(0, "COP")).toBeNull();
    expect(planNameForAmount(-12600, "COP")).toBeNull();
  });

  it("no resuelve sin monto", () => {
    expect(planNameForAmount(null, "COP")).toBeNull();
  });

  it("no resuelve un monto con centavos", () => {
    expect(planNameForAmount(12600.5, "COP")).toBeNull();
  });

  it("normaliza el monto sin decimales de punto flotante", () => {
    expect(planNameForAmount(12600.0, "COP")).toBe("starter");
    expect(planNameForAmount(41960.0, "COP")).toBe("pro");
  });

  it("compara la moneda sin distinguir mayúsculas", () => {
    expect(planNameForAmount(12600, "cop")).toBe("starter");
  });
});
