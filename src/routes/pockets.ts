/**
 * Los recibos del pago diferido.
 *
 *   POST /v1/pockets/:id/receipts   { bundle }
 *     → { ok, contract, pocketId, asset, cap, validUntil, redeemUntil, keyId, receipts }
 *
 * La app abre un bolsillo en la cadena y manda aquí el paquete con la atestación
 * de sus llaves. El relayer no se fía de nada de lo que recibe:
 *
 *  1. lee el bolsillo en la cadena (`status`). Si no está, 404;
 *  2. el SHA-256 del paquete tiene que ser el que se anotó al abrirlo;
 *  3. el verificador (src/attest) da un nivel a cada llave;
 *  4. la clave atestiguada `k` tiene que ser la que guarda el bolsillo en `k`.
 *
 * Entonces firma un recibo por llave, con el activo, el tope y los plazos que
 * leyó. O todos o ninguno: si una sola llave falla, ATTESTATION_REJECTED con sus
 * motivos en `details.reasons`.
 *
 * Los recibos se guardan. Pedirlos otra vez devuelve los mismos, sin verificar
 * de nuevo. La lista de revocación de Google se descarga en el paso 3, cuando ya
 * se sabe que el bolsillo existe y que el paquete es el suyo.
 *
 * Las rutas existen con un `pocket` configurado (`POCKET_DEPLOYMENT_FILE`) y una
 * llave para firmar (`RECEIPT_SIGNING_SECRET`). No llevan más cupo que el de por
 * IP y minuto. El identificador del bolsillo no se escribe en el log: lleva a la
 * transacción que lo abrió, y esa línea lleva el seudónimo de quien pide.
 */
import { createHash } from "node:crypto";
import type { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { attestationChallenge } from "../attest/bundle.js";
import type { RejectionCode } from "../attest/errors.js";
import type { AppIdentity, Level } from "../attest/policy.js";
import { type AttestationReport, type VerifyOptions, verifyAttestation } from "../attest/verify.js";
import { RelayerError } from "../errors.js";
import { receiptKeyId, receiptStatement } from "../pockets/receipt.js";
import { type PocketRef, pocketRefBytes } from "../pockets/ref.js";
import type { PocketStatus } from "../pockets/status.js";
import type { SignedReceipt } from "../pockets/store.js";
import { parseBody, parseParams, pocketParams, receiptsBody } from "../schemas.js";

export const RECEIPTS_ROUTE = "/v1/pockets/:id/receipts";
/** Un paquete de 16 llaves, en base64: hasta 9 KB por cadena. Las de los teléfonos de prueba pesan menos de 4. */
export const RECEIPTS_BODY_LIMIT_BYTES = 192 * 1024;

export interface ReceiptOptions {
  /** El contrato `pocket`. */
  contract: string;
  /** La app que tiene que haber creado las llaves. */
  app: AppIdentity;
  /** La llave que firma los recibos. */
  signer: Keypair;
  attestation?: Pick<VerifyOptions, "fetch" | "roots"> | undefined;
}

/** Los motivos del verificador y los que solo se ven con el bolsillo delante. */
interface Refusal {
  code: RejectionCode | "wrong_bundle" | "wrong_key_count" | "wrong_public_key";
  message: string;
}

function refused(reasons: readonly Refusal[], keyIndex?: number): RelayerError {
  const message = reasons.map((reason) => reason.message).join(" ");
  return new RelayerError("ATTESTATION_REJECTED", keyIndex === undefined ? message : `Llave ${keyIndex}: ${message}`, {
    reasons: reasons.map(({ code }) => code).join(","),
    ...(keyIndex === undefined ? {} : { keyIndex }),
  });
}

/** Las llaves del bolsillo con su nivel. Lanza si alguna no lo tiene, o si no es la que guarda el bolsillo. */
function verifiedKeys(report: AttestationReport, pocket: PocketStatus): { keyIndex: number; publicKey: string; level: Level }[] {
  if (report.reasons.length > 0) throw refused(report.reasons);
  if (report.keys.length !== pocket.keys.length) {
    throw refused([{ code: "wrong_key_count", message: `El paquete trae ${report.keys.length} llaves y el bolsillo tiene ${pocket.keys.length}.` }]);
  }
  return report.keys.map(({ index, result, reasons, publicKey }) => {
    if (result === "rejected") throw refused(reasons, index);
    if (publicKey === null || publicKey !== pocket.keys[index]?.publicKey) {
      throw refused([{ code: "wrong_public_key", message: "La clave atestiguada no es la que guarda el bolsillo en ese índice." }], index);
    }
    return { keyIndex: index, publicKey, level: result };
  });
}

export function registerReceiptRoute(app: FastifyInstance, ctx: RouteContext, options: ReceiptOptions): void {
  const { contract, signer } = options;
  const keyId = receiptKeyId(signer.publicKey());

  app.post(RECEIPTS_ROUTE, { bodyLimit: RECEIPTS_BODY_LIMIT_BYTES }, async (req) => {
    const { id: pocketId } = parseParams(pocketParams, req.params);
    const bundle = Buffer.from(parseBody(receiptsBody, req.body).bundle, "base64");

    const reading = await ctx.service.pocketStatus(pocketId);
    if (reading === undefined) throw new RelayerError("POCKET_NOT_FOUND", "No hay ningún bolsillo con ese identificador.", { pocketId });
    const { pocket, ledger } = reading;
    if (createHash("sha256").update(bundle).digest("hex") !== pocket.attestationHash) {
      throw refused([{ code: "wrong_bundle", message: "El paquete de atestación no es el que se anotó al abrir el bolsillo." }]);
    }

    const ref: PocketRef = { networkPassphrase: ctx.config.networkPassphrase, contract, pocketId: Buffer.from(pocketId, "hex") };
    const of = { contract, pocketId, signer: signer.publicKey() };
    let receipts: readonly SignedReceipt[] = ctx.state.receipts.find(of);
    if (receipts.length === 0) {
      const expected = { challenge: attestationChallenge(pocketRefBytes(ref)), app: options.app };
      const report = await verifyAttestation(bundle, expected, { now: new Date(ctx.now()), ...options.attestation });
      if (report.reasons.some(({ code }) => code === "revocation_list_unavailable")) {
        req.log.warn({ reasons: report.reasons }, "recibos: no se pudo descargar la lista de revocación de Google");
        throw new RelayerError("REVOCATION_LIST_UNAVAILABLE", "No se pudo descargar la lista de llaves revocadas de Google, y sin ella no se firma ningún recibo.");
      }
      const { asset, cap, validUntil, redeemUntil } = pocket;
      const signed = verifiedKeys(report, pocket).map((key) => {
        const statement = receiptStatement(ref, { ...key, asset, cap, validUntil, redeemUntil, observedLedger: ledger });
        return { keyIndex: key.keyIndex, level: key.level, observedLedger: ledger, signature: Buffer.from(signer.sign(statement)).toString("hex") };
      });
      receipts = ctx.state.receipts.save(of, signed);
      const warnings = report.keys.flatMap((key) => key.warnings.map(({ code }) => code));
      req.log.info({ levels: signed.map(({ level }) => level).join(""), warnings }, "recibos firmados");
    }

    return {
      ok: true,
      contract,
      pocketId,
      asset: pocket.asset,
      cap: pocket.cap.toString(),
      validUntil: pocket.validUntil,
      redeemUntil: pocket.redeemUntil,
      keyId,
      receipts: receipts.map((receipt) => ({ ...receipt, publicKey: pocket.keys[receipt.keyIndex]?.publicKey })),
    };
  });
}
