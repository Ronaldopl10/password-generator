/**
 * Lectura y validación de la configuración de Mercado Pago.
 *
 * Todo lo que necesita el módulo (`signature`, `client`, webhook) sale de acá.
 * La validación junta **todos** los problemas en un solo error: así una config a
 * medio cargar se arregla de una vez y no de a un reinicio por variable.
 *
 * Ningún issue puede repetir el valor de una credencial: estos mensajes
 * terminan en logs y en alertas. Sólo se nombra la variable y qué está mal.
 *
 * **Límite conocido**: el prefijo del access token NO distingue prueba de
 * producción. Mercado Pago emite credenciales de prueba que también empiezan
 * con `APP_USR-` (verificado en el panel, dic-2026), así que este módulo no
 * puede validar el entorno y no lo intenta: inventar esa guardia daba una
 * falsa sensación de seguridad. El entorno real se verifica fuera de banda con
 * `GET /users/me`: un usuario de prueba responde `nickname: "TESTUSER…"` y
 * `tags` con `test_user`; una cuenta real, no.
 */

export interface MercadoPagoConfig {
  /** `MP_ACCESS_TOKEN`. El prefijo sólo prueba que es un token de MP. */
  accessToken: string;
  /** `MP_WEBHOOK_SECRET`: clave secreta de la firma `x-signature`. */
  webhookSecret: string;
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

  if (!accessToken) {
    issues.push("MP_ACCESS_TOKEN: missing");
  } else if (
    !accessToken.startsWith(ACCESS_TOKEN_PRODUCTION_PREFIX) &&
    !accessToken.startsWith(ACCESS_TOKEN_TEST_PREFIX)
  ) {
    // Sólo se valida la forma: atajar un valor pegado por error. El prefijo no
    // dice si el token es de prueba o de producción (ver cabecera del módulo).
    issues.push('MP_ACCESS_TOKEN: must start with "APP_USR-" or "TEST-"');
  }

  // El secreto lo emite MP: no le imponemos formato ni largo mínimo.
  const webhookSecret = readTrimmed(env, "MP_WEBHOOK_SECRET");

  if (!webhookSecret) {
    issues.push("MP_WEBHOOK_SECRET: missing");
  }

  if (issues.length > 0) {
    throw new MercadoPagoConfigError(issues);
  }

  return {
    accessToken,
    webhookSecret,
  };
}
