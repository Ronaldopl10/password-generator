import { describe, expect, it } from "vitest";

import {
  MercadoPagoConfigError,
  readMercadoPagoConfig,
} from "@/lib/billing/mercadopago/env";

/**
 * Config de Mercado Pago. El patrón que se copia de `dodo/env.ts`: una config a
 * medio cargar devuelve **todos** los problemas juntos, y ningún issue repite
 * el valor de una credencial (esto termina en logs y en las alertas).
 */

const PRODUCTION_TOKEN = "APP_USR-1234567890123456-120414-abc123def456-987654321";
const TEST_TOKEN = "TEST-1234567890123456-120414-abc123def456-987654321";
const SECRET = "4f8a2b9c1d3e5f708192a3b4c5d6e7f0";

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    MP_ACCESS_TOKEN: PRODUCTION_TOKEN,
    MP_WEBHOOK_SECRET: SECRET,
    ...overrides,
  };
}

function issuesOf(overrides: Record<string, string | undefined>): string[] {
  try {
    readMercadoPagoConfig(env(overrides));
  } catch (error) {
    if (error instanceof MercadoPagoConfigError) {
      return [...error.issues];
    }

    throw error;
  }

  throw new Error("expected readMercadoPagoConfig to throw");
}

describe("readMercadoPagoConfig: casos válidos", () => {
  it("lee un token de producción y deriva el entorno del prefijo", () => {
    expect(readMercadoPagoConfig(env())).toEqual({
      accessToken: PRODUCTION_TOKEN,
      webhookSecret: SECRET,
      environment: "production",
    });
  });

  it("deriva el entorno de test desde el prefijo del token", () => {
    const config = readMercadoPagoConfig(env({ MP_ACCESS_TOKEN: TEST_TOKEN }));

    expect(config.environment).toBe("test");
  });

  it("recorta espacios alrededor de los valores", () => {
    const config = readMercadoPagoConfig(
      env({
        MP_ACCESS_TOKEN: `  ${PRODUCTION_TOKEN}  `,
        MP_WEBHOOK_SECRET: ` ${SECRET} `,
      })
    );

    expect(config.accessToken).toBe(PRODUCTION_TOKEN);
    expect(config.webhookSecret).toBe(SECRET);
  });
});

describe("readMercadoPagoConfig: rechazos", () => {
  it("rechaza si falta el access token", () => {
    expect(issuesOf({ MP_ACCESS_TOKEN: undefined })).toEqual([
      "MP_ACCESS_TOKEN: missing",
    ]);
  });

  it("rechaza si falta la clave secreta del webhook", () => {
    expect(issuesOf({ MP_WEBHOOK_SECRET: undefined })).toEqual([
      "MP_WEBHOOK_SECRET: missing",
    ]);
  });

  it("trata como faltantes los valores vacíos o de sólo espacios", () => {
    const issues = issuesOf({ MP_ACCESS_TOKEN: "   ", MP_WEBHOOK_SECRET: "" });

    expect(issues).toEqual([
      "MP_ACCESS_TOKEN: missing",
      "MP_WEBHOOK_SECRET: missing",
    ]);
  });

  it("junta todos los problemas en un solo error, no falla en el primero", () => {
    const issues = issuesOf({
      MP_ACCESS_TOKEN: undefined,
      MP_WEBHOOK_SECRET: undefined,
    });

    expect(issues).toHaveLength(2);
  });

  it("rechaza un token con prefijo desconocido", () => {
    expect(issuesOf({ MP_ACCESS_TOKEN: "sk_live_algo" })).toEqual([
      'MP_ACCESS_TOKEN: must start with "APP_USR-" or "TEST-"',
    ]);
  });

  it("el error se identifica por su nombre y trae los issues", () => {
    try {
      readMercadoPagoConfig(env({ MP_WEBHOOK_SECRET: undefined }));
      throw new Error("expected readMercadoPagoConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(MercadoPagoConfigError);
      expect((error as MercadoPagoConfigError).name).toBe(
        "MercadoPagoConfigError"
      );
      expect((error as MercadoPagoConfigError).message).toContain(
        "MP_WEBHOOK_SECRET: missing"
      );
    }
  });
});

describe("readMercadoPagoConfig: guardia de credencial de test en producción", () => {
  it("rechaza un token de test en un despliegue de producción", () => {
    const issues = issuesOf({
      MP_ACCESS_TOKEN: TEST_TOKEN,
      VERCEL_ENV: "production",
    });

    expect(issues).toEqual([
      "MP_ACCESS_TOKEN: a test token cannot be used in a production deployment",
    ]);
  });

  it("permite un token de test en preview y en local", () => {
    expect(() =>
      readMercadoPagoConfig(env({ MP_ACCESS_TOKEN: TEST_TOKEN, VERCEL_ENV: "preview" }))
    ).not.toThrow();

    expect(() =>
      readMercadoPagoConfig(env({ MP_ACCESS_TOKEN: TEST_TOKEN }))
    ).not.toThrow();
  });

  it("no dice nada con un token de producción en producción", () => {
    expect(() =>
      readMercadoPagoConfig(env({ VERCEL_ENV: "production" }))
    ).not.toThrow();
  });
});

describe("readMercadoPagoConfig: no filtra credenciales", () => {
  it("ningún issue repite el valor del token ni de la clave secreta", () => {
    const token = "token-que-no-debe-aparecer";
    const secret = "secreto-que-no-debe-aparecer";
    const issues = issuesOf({
      MP_ACCESS_TOKEN: token,
      MP_WEBHOOK_SECRET: secret,
      VERCEL_ENV: "production",
    });

    for (const issue of issues) {
      expect(issue).not.toContain(token);
      expect(issue).not.toContain(secret);
    }
  });
});
