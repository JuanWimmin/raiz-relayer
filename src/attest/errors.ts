/** Por qué se rechaza una atestación. */

/**
 * Los motivos. Son parte de la salida del verificador, que leen otros
 * programas: se pueden añadir, no renombrar.
 */
export type RejectionCode =
  /** Un certificado no se puede leer, o trae bytes de más. */
  | "malformed_certificate"
  /** La cadena no acaba en una de las raíces fijadas. */
  | "untrusted_root"
  /** Un certificado no lo firmó el siguiente. */
  | "broken_chain"
  /** La cadena no tiene la forma de las que da Android: sobran o faltan certificados. */
  | "unexpected_chain"
  | "expired_certificate"
  | "not_yet_valid_certificate"
  | "revoked_certificate"
  /** La lista de revocación no se pudo descargar o leer. Sin ella no se afirma nada. */
  | "revocation_list_unavailable"
  /** El certificado de la llave no trae la extensión de la atestación. */
  | "missing_attestation"
  /** La extensión está en otro certificado, o más de una vez. */
  | "misplaced_attestation"
  /** La extensión no tiene la forma que define Android. */
  | "malformed_attestation";

/** La atestación se rechaza. `code` es para programas; el mensaje, para personas. */
export class AttestationError extends Error {
  readonly code: RejectionCode;

  constructor(code: RejectionCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AttestationError";
    this.code = code;
  }
}
