/**
 * `raiz-relayer attest verify`: comprueba la atestación de las llaves de un
 * bolsillo y dice el nivel de cada una. La usa cualquiera, desde cualquier
 * máquina: no necesita la base, ni la configuración, ni ninguna clave. Solo
 * descarga de Google la lista de revocación.
 *
 * Por la salida estándar va el informe en JSON (docs/attestation.md); por la de
 * errores, el resumen para personas.
 *
 * Códigos de salida (ATTEST_EXIT): 0 todas las llaves tienen nivel, 1 alguna se
 * rechaza o no se pudo comprobar, 2 uso incorrecto, 4 no se pudo leer un archivo
 * (entonces la salida estándar queda vacía).
 */
import { readFileSync } from "node:fs";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { attestationChallenge } from "../attest/bundle.js";
import { AttestationError } from "../attest/errors.js";
import { type AppIdentity, RAIZ_APP } from "../attest/policy.js";
import { type RevocationList, parseRevocationList } from "../attest/revocation.js";
import { type AttestationReport, type KeyReport, verifyAttestation } from "../attest/verify.js";
import { pocketRefBytes } from "../pockets/ref.js";
import { CliUsageError } from "./invites.js";
import type { CliIo } from "./run.js";

export const ATTEST_EXIT = { accepted: 0, rejected: 1, unreadable: 4 } as const;

export interface AttestFlags {
  contract?: string;
  pocket?: string;
  passphrase?: string;
  challenge?: string;
  app?: string;
  at?: string;
  "revocation-list"?: string;
}

const HEX32_RE = /^[0-9a-f]{64}$/i;
const APP_RE = /^([A-Za-z][\w.]*):([0-9a-f]{64})$/i;
/** Con milisegundos o sin ellos: el informe los trae. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** El reto con el que se tienen que haber creado las llaves: el del bolsillo, o el que se dé. */
function challengeOf({ contract, pocket, passphrase, challenge }: AttestFlags): Buffer {
  if (challenge !== undefined) {
    if (contract !== undefined || pocket !== undefined || passphrase !== undefined) throw new CliUsageError("--challenge va solo: el bolsillo (--contract, --pocket y --passphrase) es la otra forma de decir el reto.");
    if (!HEX32_RE.test(challenge)) throw new CliUsageError("--challenge son 64 caracteres hex.");
    return Buffer.from(challenge, "hex");
  }
  if (contract === undefined || pocket === undefined) throw new CliUsageError("attest verify necesita --contract y --pocket, o --challenge.");
  if (!StrKey.isValidContract(contract)) throw new CliUsageError("--contract es la dirección del contrato `pocket`: empieza por C.");
  if (!HEX32_RE.test(pocket)) throw new CliUsageError("--pocket es el identificador del bolsillo: 64 caracteres hex.");
  return attestationChallenge(pocketRefBytes({ networkPassphrase: passphrase ?? Networks.TESTNET, contract, pocketId: Buffer.from(pocket, "hex") }));
}

function appOf(text: string | undefined): AppIdentity {
  if (text === undefined) return RAIZ_APP;
  const [, packageName, signingDigest] = APP_RE.exec(text) ?? [];
  if (packageName === undefined || signingDigest === undefined) throw new CliUsageError("--app tiene la forma <paquete>:<SHA-256 del certificado de su firma, 64 caracteres hex>.");
  return { packageName, signingDigest: signingDigest.toLowerCase() };
}

function dateOf(text: string): Date {
  const date = new Date(text);
  // Para `Date`, el 30 de febrero es el 2 de marzo: se nota al volver a escribirlo.
  if (!DATE_RE.test(text) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== text.slice(0, 19)) throw new CliUsageError("--at es una fecha en UTC, como 2026-12-26T18:00:00Z.");
  return date;
}

function lineOf({ index, result, reasons, warnings }: KeyReport): string[] {
  const verdict = result === "A" ? "nivel A: el hardware impone que firme una sola vez" : result === "B" ? "nivel B: que firme una sola vez lo impone Android" : "rechazada";
  return [`Llave ${index}: ${verdict}.`, ...[...reasons, ...warnings].map(({ message }) => `  ${message}`)];
}

function summaryOf(report: AttestationReport, live: boolean): string[] {
  return [
    ...report.reasons.map(({ message }) => message),
    ...report.keys.flatMap(lineOf),
    report.accepted ? "El bolsillo puede recibir recibos." : "El bolsillo no puede recibir ningún recibo.",
    ...(live ? [] : [`Repetición: se verificó con la fecha ${report.date} o con una lista guardada, no con las de ahora.`]),
  ];
}

/** Corre la orden y devuelve el código de salida. Lanza `CliUsageError` si el uso es incorrecto. */
export async function runAttest(action: string | undefined, args: readonly string[], flags: AttestFlags, io: Pick<CliIo, "out" | "err" | "now" | "fetch">): Promise<number> {
  if (action !== "verify") throw new CliUsageError("attest recibe una acción: verify.");
  const [file, ...extra] = args;
  if (file === undefined || extra.length > 0) throw new CliUsageError("attest verify recibe un argumento: el paquete de atestación.");
  const expected = { challenge: challengeOf(flags), app: appOf(flags.app) };
  const now = flags.at === undefined ? new Date((io.now ?? Date.now)()) : dateOf(flags.at);

  let bundle: Buffer;
  let revocationList: RevocationList | undefined;
  try {
    bundle = readFileSync(file);
    if (flags["revocation-list"] !== undefined) revocationList = parseRevocationList(readFileSync(flags["revocation-list"]));
  } catch (e) {
    io.err(e instanceof AttestationError ? `Error: ${e.message}` : `Error: no se pudo leer un archivo: ${(e as Error).message}`);
    return ATTEST_EXIT.unreadable;
  }

  const report = await verifyAttestation(bundle, expected, { now, revocationList, fetch: io.fetch });
  // Con otra fecha o con una lista guardada, el resultado es el de aquel día. El informe lo dice.
  const live = flags.at === undefined && revocationList === undefined;
  io.out(JSON.stringify({ ...report, live }, null, 2));
  for (const line of summaryOf(report, live)) io.err(line);
  return report.accepted ? ATTEST_EXIT.accepted : ATTEST_EXIT.rejected;
}
