/**
 * Lectura y validación de la configuración de Mercado Pago.
 *
 * Todo lo que necesita el módulo (`signature`, `client`, webhook) sale de acá.
 * La validación junta **todos** los problemas en un solo error: así una config a
 * medio cargar se arregla de una vez y no de a un reinicio por variable.
 *
 * Ningún issue puede repetir el valor de una credencial: estos mensajes
 * terminan en logs y en alertas. Sólo se nombra la variable y qué está mal.
 */

/** Entorno derivado del prefijo del access token, nunca configurado a mano. */
export type MercadoPagoEnvironment = "test" | "production";

export interface MercadoPagoConfig {
  /** `MP_ACCESS_TOKEN` (`APP_USR-…` en producción, `TEST-…` en test). */
  accessToken: string;
  /** `MP_WEBHOOK_SECRET`: clave secreta de la firma `x-signature`. */
  webhookSecret: string;
  /** Entorno al que apunta el token, derivado de su prefijo. */
  environment: MercadoPagoEnvironment;
}

/** Error único con todos los problemas de configuración encontrados. */
export class MercadoPagoConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid Mercado Pago configuration:\n  - ${issues.join("\n  - ")}`);
    this.name = "MercadoPagoConfigError";
    this.issues = issues;
  }
}

type Env = Record<string, string | undefined>;

const ACCESS_TOKEN_PRODUCTION_PREFIX = "APP_USR-";
const ACCESS_TOKEN_TEST_PREFIX = "TEST-";

function readTrimmed(env: Env, name: string): string {
  return (env[name] ?? "").trim();
}

/**
 * Valida el entorno y devuelve la configuración tipada.
 *
 * Lanza un `MercadoPagoConfigError` con la lista completa de variables faltantes
 * o inválidas. Se pasa `env` sólo para tests: en runtime el default es
 * `process.env`.
 */
export function readMercadoPagoConfig(env: Env = process.env): MercadoPagoConfig {
  const issues: string[] = [];

  const accessToken = readTrimmed(env, "MP_ACCESS_TOKEN");
  const tokenIsTest = accessToken.startsWith(ACCESS_TOKEN_TEST_PREFIX);
  const tokenIsProduction = accessToken.startsWith(
    ACCESS_TOKEN_PRODUCTION_PREFIX
  );

  if (!accessToken) {
    issues.push("MP_ACCESS_TOKEN: missing");
  } else if (!tokenIsTest && !tokenIsProduction) {
    issues.push(
      'MP_ACCESS_TOKEN: must start with "APP_USR-" or "TEST-"'
    );
  }

  // El secreto lo emite MP: no le imponemos formato ni largo mínimo.
  const webhookSecret = readTrimmed(env, "MP_WEBHOOK_SECRET");

  if (!webhookSecret) {
    issues.push("MP_WEBHOOK_SECRET: missing");
  }

  // Un token de test en producción cobraría contra el entorno equivocado (o
  // dejaría de cobrar sin que nadie se entere): es un error de despliegue.
  const vercelEnv = readTrimmed(env, "VERCEL_ENV");

  if (tokenIsTest && vercelEnv === "production") {
    issues.push(
      "MP_ACCESS_TOKEN: a test token cannot be used in a production deployment"
    );
  }

  // El entorno se deriva del prefijo: no hay variable que lo configure.
  const environment: MercadoPagoEnvironment = tokenIsTest
    ? "test"
    : "production";

  if (issues.length > 0) {
    throw new MercadoPagoConfigError(issues);
  }

  return {
    accessToken,
    webhookSecret,
    environment,
  };
}
