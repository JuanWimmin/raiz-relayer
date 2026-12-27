/**
 * Qué nivel merece una llave por lo que dice su atestación, una vez comprobado
 * que lo dice el hardware de un teléfono (src/attest/chain.ts).
 *
 *   A   el hardware impone que la llave firme una sola vez
 *   B   lo impone Android: hay que fiarse del sistema operativo
 *
 * Todo lo que falta, sobra o se contradice es un motivo de rechazo. Las reglas
 * son las comprobaciones 3, 6, 7 y 8 de la sección 6 de la especificación, y tres
 * de la propia llave: del mismo hardware seguro que su atestación, creada en él y
 * solo para firmar.
 */
import { visible } from "../text.js";
import type { Reason, RejectionCode } from "./errors.js";
import type { KeyDescription } from "./keyDescription.js";

export type Level = "A" | "B";

/** Una app de Android: su nombre de paquete y con qué certificado se firma. */
export interface AppIdentity {
  readonly packageName: string;
  /** SHA-256 del certificado, en hexadecimal y en minúsculas. */
  readonly signingDigest: string;
}

/**
 * RAÍZ, firmada con la llave de sus versiones publicadas. La huella es la de
 * `android/signing-cert.sha256` del monorepo y no cambia desde la 0.5.0.
 */
export const RAIZ_APP: AppIdentity = {
  packageName: "com.raiz.app",
  signingDigest: "be90e9b939095dea6658ddabe746507cfa42023381a58e2c7725a95f7f6f0b65",
};

const APP_RE = /^([A-Za-z][\w.]*):([0-9a-f]{64})$/i;

/** Otra app, escrita como `<paquete>:<SHA-256 del certificado de su firma>`. `undefined` si no tiene esa forma. */
export function parseApp(text: string): AppIdentity | undefined {
  const [, packageName, signingDigest] = APP_RE.exec(text) ?? [];
  return packageName === undefined || signingDigest === undefined ? undefined : { packageName, signingDigest: signingDigest.toLowerCase() };
}

/** Con qué se compara la atestación. */
export interface Expected {
  /** El reto del bolsillo (`attestationChallenge`). */
  readonly challenge: Uint8Array;
  readonly app: AppIdentity;
}

/** `KeyOrigin::GENERATED`: la llave nació dentro del hardware. */
const GENERATED = 0;
/** `KeyPurpose::SIGN`. */
const SIGN = 2;

const only = <T>(items: readonly T[] | undefined, item: T): boolean => items?.length === 1 && items[0] === item;

/** El nivel de la llave, o por qué no tiene ninguno: todos los motivos, no solo el primero. */
export function levelOf(key: KeyDescription, expected: Expected): { level: Level } | { reasons: Reason[] } {
  const { softwareEnforced: software, hardwareEnforced: hardware } = key;
  const reasons: Reason[] = [];
  const refuse = (code: RejectionCode, message: string): void => void reasons.push({ code, message });

  if (!key.challenge.equals(expected.challenge)) refuse("wrong_challenge", "El reto de la llave no es el de este bolsillo.");
  if (key.attestationSecurityLevel === "Software" || key.attestationSecurityLevel !== key.keyMintSecurityLevel) {
    refuse(
      "wrong_security_level",
      `La llave y su atestación tienen que ser del mismo hardware seguro, y son de ${key.keyMintSecurityLevel} y de ${key.attestationSecurityLevel}.`,
    );
  }

  // Con el cargador desbloqueado o un sistema sin verificar, lo que diga `softwareEnforced` no vale nada.
  const boot = hardware.rootOfTrust;
  if (boot === undefined) refuse("missing_root_of_trust", "El hardware no dice cómo arrancó el teléfono.");
  if (boot?.deviceLocked === false) refuse("bootloader_unlocked", "El cargador (bootloader) del teléfono está desbloqueado.");
  if (boot !== undefined && boot.verifiedBootState !== "Verified") {
    refuse("boot_not_verified", `El arranque del teléfono no está verificado: ${boot.verifiedBootState}.`);
  }

  // Qué app creó la llave lo escribe Android, y por eso está siempre en `softwareEnforced`.
  const { app } = software;
  if (!only(app?.packages, expected.app.packageName) || !only(app?.signingDigests, expected.app.signingDigest)) {
    const found = app === undefined ? "no consta qué app la creó" : `la creó ${visible(app.packages.join(", "))}, con la firma ${app.signingDigests.join(", ")}`;
    refuse("wrong_app", `La llave no es de ${expected.app.packageName} con la firma ${expected.app.signingDigest}: ${found}.`);
  }

  if (hardware.origin !== GENERATED) refuse("key_not_generated_in_hardware", "La llave no se creó dentro del hardware seguro.");
  if (!only(hardware.purpose, SIGN)) refuse("wrong_purpose", "La llave no es solo para firmar.");

  const [byHardware, bySystem] = [hardware.usageCountLimit, software.usageCountLimit];
  if (byHardware !== undefined && bySystem !== undefined) {
    refuse("ambiguous_usage_limit", "El límite de usos está en las dos listas: no se sabe quién lo impone.");
  } else if (byHardware === undefined && bySystem === undefined) {
    refuse("missing_usage_limit", "La llave no tiene límite de usos.");
  } else if ((byHardware ?? bySystem) !== 1) {
    refuse("wrong_usage_limit", `La llave se puede usar ${byHardware ?? bySystem} veces, y tiene que ser una.`);
  }

  return reasons.length > 0 ? { reasons } : { level: byHardware === undefined ? "B" : "A" };
}
