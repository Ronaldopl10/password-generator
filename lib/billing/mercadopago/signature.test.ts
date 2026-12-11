import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  buildManifest,
  verifyMercadoPagoSignature,
} from "@/lib/billing/mercadopago/signature";

/**
 * Firma de Mercado Pago, tal como la manda el webhook:
 *
 *   x-signature: ts=1704908010,v1=<hmac-sha256 hex>
 *   x-request-id: <id del request>
 *   (query) data.id=<id del recurso>
 *
 * El manifest es `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` con el id en
 * minúsculas, firmado con la clave secreta del webhook.
 */

const SECRET = "clave-secreta-de-prueba";
const OTHER_SECRET = "otra-clave-distinta";
const REQUEST_ID = "8d5e6a1c-1f5f-4f0e-9f3a-1a2b3c4d5e6f";
const DATA_ID = "2c4f9e1a7b3d4c5e6f708192";
const TS = "1704908010";

function hmac(manifest: string, secret: string = SECRET): string {
  return createHmac("sha256", secret).update(manifest).digest("hex");
}

function signatureFor(
  dataId: string = DATA_ID,
  requestId: string = REQUEST_ID,
  ts: string = TS,
  secret: string = SECRET
): string {
  return `ts=${ts},v1=${hmac(buildManifest(dataId, requestId, ts), secret)}`;
}

function baseInput() {
  return {
    signatureHeader: signatureFor(),
    requestId: REQUEST_ID,
    dataId: DATA_ID,
  };
}

describe("buildManifest", () => {
  it("arma el manifest en el orden y con los separadores que firma MP", () => {
    expect(buildManifest("2c4f9e1a7b3d4c5e6f708192", "req-1", "1704908010")).toBe(
      "id:2c4f9e1a7b3d4c5e6f708192;request-id:req-1;ts:1704908010;"
    );
  });

  it("pasa el id a minúsculas, como pide MP para ids alfanuméricos", () => {
    expect(buildManifest("ABC123", "req-1", "1704908010")).toBe(
      "id:abc123;request-id:req-1;ts:1704908010;"
    );
  });
});

describe("verifyMercadoPagoSignature: casos válidos", () => {
  it("acepta una firma que coincide con el secreto", () => {
    expect(verifyMercadoPagoSignature(baseInput(), { secret: SECRET })).toEqual({
      valid: true,
    });
  });

  it("acepta un id alfanumérico aunque llegue en mayúsculas", () => {
    const input = {
      signatureHeader: signatureFor("ABC123"),
      requestId: REQUEST_ID,
      dataId: "ABC123",
    };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: true,
    });
  });

  it("acepta si alguno de varios v1 coincide (el header admite más de uno)", () => {
    const buena = hmac(buildManifest(DATA_ID, REQUEST_ID, TS));
    const input = {
      ...baseInput(),
      signatureHeader: `ts=${TS},v1=${"0".repeat(64)},v1=${buena}`,
    };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: true,
    });
  });
});

describe("verifyMercadoPagoSignature: rechazos", () => {
  it("rechaza cuando falta el header x-signature", () => {
    const input = { ...baseInput(), signatureHeader: null };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "missing_header",
    });
  });

  it("rechaza un header vacío igual que uno ausente", () => {
    const input = { ...baseInput(), signatureHeader: "   " };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "missing_header",
    });
  });

  it("rechaza un header sin ts ni v1", () => {
    const input = { ...baseInput(), signatureHeader: "cualquier-cosa" };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "malformed_header",
    });
  });

  it("rechaza un header con ts pero sin v1", () => {
    const input = { ...baseInput(), signatureHeader: `ts=${TS}` };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "malformed_header",
    });
  });

  it("rechaza cuando falta x-request-id: sin él el manifest no se puede armar", () => {
    const input = { ...baseInput(), requestId: null };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "missing_parts",
    });
  });

  it("rechaza cuando falta data.id", () => {
    const input = { ...baseInput(), dataId: "" };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "missing_parts",
    });
  });

  it("rechaza cuando no hay clave secreta configurada", () => {
    expect(verifyMercadoPagoSignature(baseInput(), { secret: "" })).toEqual({
      valid: false,
      reason: "missing_secret",
    });
  });

  it("rechaza una firma calculada con otro secreto", () => {
    const input = {
      ...baseInput(),
      signatureHeader: signatureFor(DATA_ID, REQUEST_ID, TS, OTHER_SECRET),
    };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "mismatch",
    });
  });

  it("rechaza si el request-id no es el que se firmó (body reusado con otro header)", () => {
    const input = { ...baseInput(), requestId: "otro-request-id" };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "mismatch",
    });
  });

  it("rechaza si el data.id no es el que se firmó (se cambia el recurso apuntado)", () => {
    const input = { ...baseInput(), dataId: "000000000000000000000000" };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "mismatch",
    });
  });

  it("no explota con una firma de largo distinto al del HMAC", () => {
    // `timingSafeEqual` tira si los buffers miden distinto: comparar sin
    // normalizar convertiría un intento inválido en un 500.
    const input = { ...baseInput(), signatureHeader: `ts=${TS},v1=abc` };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "mismatch",
    });
  });

  it("no explota con un v1 que no es hexadecimal", () => {
    const input = {
      ...baseInput(),
      signatureHeader: `ts=${TS},v1=${"z".repeat(64)}`,
    };

    expect(verifyMercadoPagoSignature(input, { secret: SECRET })).toEqual({
      valid: false,
      reason: "mismatch",
    });
  });
});

describe("verifyMercadoPagoSignature: antigüedad opcional", () => {
  const now = new Date("2026-12-04T12:00:00.000Z");
  const freshTs = String(Math.floor(now.getTime() / 1000));

  it("sin maxAgeSeconds no mira el reloj (MP reintenta durante horas)", () => {
    const input = {
      ...baseInput(),
      signatureHeader: signatureFor(DATA_ID, REQUEST_ID, "1704908010"),
    };

    expect(
      verifyMercadoPagoSignature(input, { secret: SECRET, now })
    ).toEqual({ valid: true });
  });

  it("con maxAgeSeconds rechaza un ts más viejo que la ventana", () => {
    const input = {
      ...baseInput(),
      signatureHeader: signatureFor(DATA_ID, REQUEST_ID, freshTs),
    };

    expect(
      verifyMercadoPagoSignature(input, {
        secret: SECRET,
        now,
        maxAgeSeconds: 300,
      })
    ).toEqual({ valid: true });

    const viejo = {
      ...baseInput(),
      signatureHeader: signatureFor(DATA_ID, REQUEST_ID, "1704908010"),
    };

    expect(
      verifyMercadoPagoSignature(viejo, { secret: SECRET, now, maxAgeSeconds: 300 })
    ).toEqual({ valid: false, reason: "stale" });
  });
});
