/**
 * Los recibos que firmó este relayer.
 *
 * Se guardan por dos motivos. Una app que no recibió la respuesta pide los
 * recibos otra vez y tiene que recibir los mismos, sin repetir la verificación.
 * Y si alguien robara la llave de los recibos, esto es lo que distingue los que
 * firmó el relayer de los que no.
 */
import type { Level } from "../attest/policy.js";
import type { Db, Statement } from "../db/open.js";
import { transaction } from "../db/tx.js";

/** De quién son los recibos: un bolsillo de un contrato, y con qué clave del operador se firmaron. */
export interface ReceiptsOf {
  readonly contract: string;
  /** 64 caracteres hex en minúsculas. */
  readonly pocketId: string;
  /** Clave pública (`G…`). */
  readonly signer: string;
}

/** Lo que un recibo añade a lo que ya dice la cadena. */
export interface SignedReceipt {
  readonly keyIndex: number;
  readonly level: Level;
  readonly observedLedger: number;
  /** 64 bytes, en hexadecimal. */
  readonly signature: string;
}

export class ReceiptStore {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly select: Statement<SignedReceipt>;
  private readonly insert: Statement;

  constructor(db: Db, opts: { now?: (() => number) | undefined } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.select = db.prepare<SignedReceipt>(
      `SELECT key_index AS keyIndex, level, observed_ledger AS observedLedger, signature
       FROM pocket_receipts WHERE contract_id = ? AND pocket_id = ? AND signer = ? ORDER BY key_index`,
    );
    this.insert = db.prepare(
      `INSERT INTO pocket_receipts (contract_id, pocket_id, signer, key_index, level, observed_ledger, signature, issued_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  /** Los de ese bolsillo, por índice de llave. Vacío si no se firmó ninguno. */
  find({ contract, pocketId, signer }: ReceiptsOf): SignedReceipt[] {
    return this.select.all([contract, pocketId, signer]);
  }

  /** Guarda los de un bolsillo, todos o ninguno. Si otra petición se adelantó, valen y se devuelven los suyos. */
  save(of: ReceiptsOf, receipts: readonly SignedReceipt[]): readonly SignedReceipt[] {
    return transaction(this.db, () => {
      const before = this.find(of);
      if (before.length > 0) return before;
      const issuedAt = this.now();
      for (const r of receipts) this.insert.run([of.contract, of.pocketId, of.signer, r.keyIndex, r.level, r.observedLedger, r.signature, issuedAt]);
      return receipts;
    });
  }
}
