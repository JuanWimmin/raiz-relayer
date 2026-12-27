/**
 * Las cadenas de los teléfonos de prueba de RAÍZ. Las dio el 26-dic-2026 una app
 * de ensayo (`com.raiz.sondeo`), con una llave de un solo uso y otra sin límite.
 * Sus certificados vencen a los pocos días: para verificarlas hay que dar la
 * fecha de la captura.
 */
import { readFileSync } from "node:fs";
import type { AppIdentity } from "../../src/attest/policy.js";
import { bundleOf } from "./attest.js";

export const CAPTURED_AT = new Date("2026-12-27T01:00:00Z");

export interface PhoneKey {
  /** En hexadecimal. */
  challenge: string;
  /** Certificados en DER, en base64. */
  chain: string[];
}

export interface Phone {
  model: string;
  app: AppIdentity;
  keys: Record<"singleUse" | "unlimited", PhoneKey>;
}

export const phoneOf = (name: string): Phone =>
  JSON.parse(readFileSync(new URL(`../fixtures/attest/phones/${name}.json`, import.meta.url), "utf8")) as Phone;

/** El paquete de un bolsillo que solo tuviera esa llave. */
export const phoneBundle = ({ chain }: PhoneKey): Buffer => bundleOf([chain.map((certificate) => Buffer.from(certificate, "base64"))]);
