/** Por qué se rechaza una atestación. */

/**
 * Los motivos. Son parte de la salida del verificador, que leen otros
 * programas: se pueden añadir, no renombrar.
 */
export type RejectionCode =
  /** El paquete de atestación no se puede leer. */
  | "malformed_bundle"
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
  | "malformed_attestation"
  /** La clave no es P-256. */
  | "wrong_key_type"
  /** El reto no es el de este bolsillo. */
  | "wrong_challenge"
  /** La llave o su atestación no son del hardware seguro. */
  | "wrong_security_level"
  /** El hardware no dice cómo arrancó el teléfono. */
  | "missing_root_of_trust"
  | "bootloader_unlocked"
  | "boot_not_verified"
  /** La llave la creó otra app, o no consta cuál. */
  | "wrong_app"
  /** La llave se importó: pudo quedar una copia fuera. */
  | "key_not_generated_in_hardware"
  /** La llave sirve para algo más que firmar. */
  | "wrong_purpose"
  | "missing_usage_limit"
  /** El límite está en las dos listas: no se sabe quién lo impone. */
  | "ambiguous_usage_limit"
  /** Hay límite, pero no es de un solo uso. */
  | "wrong_usage_limit";

/** Un motivo, como sale en el informe. `code` es para programas; el mensaje, para personas. */
export interface Reason {
  readonly code: RejectionCode;
  readonly message: string;
}

/** La atestación se rechaza. `code` es para programas; el mensaje, para personas. */
export class AttestationError extends Error {
  readonly code: RejectionCode;

  constructor(code: RejectionCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AttestationError";
    this.code = code;
  }
}
