/**
 * e2e-redeem.ts — el canje real contra testnet, con el despliegue de referencia.
 *
 *   E2E_DIR=<carpeta fuera del repo> RELAYER_IMAGE=<imagen> RELAYER_ADMIN_SECRET=… npm run e2e -- prepare
 *   docker compose up -d
 *   E2E_DIR=… RELAYER_IMAGE=… npm run e2e -- run
 *
 * Es lo que corre el workflow `testnet-e2e`, a mano y al etiquetar, en el
 * entorno protegido `testnet`. Necesita el firmante real de la cuenta admin de
 * la demo (RELAYER_ADMIN_SECRET) y EMITE UNA CREDENCIAL DE VERDAD en testnet:
 * no es para correrlo en cada cambio. Qué comprueba está en
 * scripts/deploy/redeem.ts. La evidencia queda en $E2E_DIR/e1-redeem.json (o
 * donde diga E2E_OUT).
 *
 * `prepare` escribe un `.env` en esta carpeta (o donde diga E2E_ENV_FILE) y se
 * niega si ya existe: no pisa el de nadie.
 */
import { e2eSettings, runStep } from "./deploy/redeem.js";

const STEPS = ["prepare", "run"] as const;

const step = STEPS.find((name) => name === process.argv[2]);
if (step === undefined || process.argv.length > 3) {
  console.error(`Uso: npm run e2e -- <${STEPS.join("|")}>`);
  process.exitCode = 2;
} else {
  try {
    process.exitCode = await runStep(step, e2eSettings(process.env), process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}
