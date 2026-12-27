/**
 * La receta de docs/vectors/raiz-attest-v1.json: atestaciones de una raíz de
 * prueba, cada una con lo que tiene que decir de ella el verificador. El archivo
 * lo escribe `npm run attest:vectors` y las llaves son nuevas cada vez.
 */
import type { Provisioning } from "../../src/attest/chain.js";
import { attestationChallenge } from "../../src/attest/bundle.js";
import type { RejectionCode } from "../../src/attest/errors.js";
import { RAIZ_APP } from "../../src/attest/policy.js";
import { pocketRefBytes } from "../../src/pockets/ref.js";
import {
  type AttestationSpec,
  HARDWARE,
  LIMIT,
  type Link,
  type Properties,
  SOFTWARE,
  TEST_NOW,
  appId,
  bundleOf,
  int,
  issue,
  keyDescription,
  linksOf,
  newKey,
  pointOf,
  rootOfTrust,
  set,
} from "./attest.js";

/** El bolsillo de los vectores del sobre (contracts/vectors/pocket/envelope-v1.json, en el monorepo). */
export const POCKET = {
  networkPassphrase: "Test SDF Network ; September 2015",
  contract: "CD7U2YHLFCWHM5ZPHE2HINVXJ5BGXRPWTNG2DU6E3SEBX7KMAG5EUAM3",
  pocketId: "97e209aaa213195e4948cbb010dc9107630243ec1dea9399ffcc5341cd403de7",
} as const;
export const CHALLENGE = attestationChallenge(pocketRefBytes({ ...POCKET, pocketId: Buffer.from(POCKET.pocketId, "hex") }));

const REVOKED_SERIAL = "c422027a11";
const GOOD_APP: Properties = [...SOFTWARE.filter(([tag]) => tag !== 709), [709, appId([RAIZ_APP.packageName], [RAIZ_APP.signingDigest])]];
const HARDWARE_LIMIT = [...HARDWARE, ...LIMIT];

/** Las propiedades del hardware, con una cambiada. */
const withHardware = (tag: number, value: Buffer): Properties => HARDWARE_LIMIT.map((property) => (property[0] === tag ? [tag, value] : property));

/** Esa propiedad la declara Android, y no el hardware. */
const saidByAndroid = (tag: number): AttestationSpec => ({
  hardware: HARDWARE_LIMIT.filter((property) => property[0] !== tag),
  software: [...HARDWARE.filter((property) => property[0] === tag), ...GOOD_APP],
});

interface KeyRecipe {
  kind?: Provisioning;
  attestation?: AttestationSpec;
  /** Cambia la cadena antes de firmarla. */
  alter?: (links: Link[]) => void;
}

export interface KeyResult {
  result: "A" | "B" | "rejected";
  reasons: RejectionCode[];
  warnings: string[];
}

interface Recipe {
  name: string;
  why: string;
  keys: (KeyRecipe & { expected: KeyResult })[];
}

const level = (result: "A" | "B", ...warnings: string[]): KeyResult => ({ result, reasons: [], warnings });
const rejected = (...reasons: RejectionCode[]): KeyResult => ({ result: "rejected", reasons, warnings: [] });
const one = (name: string, why: string, expected: KeyResult, recipe: KeyRecipe = {}): Recipe => ({ name, why, keys: [{ ...recipe, expected }] });

const SOFTWARE_LIMIT: AttestationSpec = { hardware: HARDWARE, software: [...LIMIT, ...GOOD_APP] };
const expire = (link: Link | undefined): void => void ((link as Link).to = new Date("2027-01-01T00:00:00Z"));
/** Ese certificado lo firma cualquiera, y no la llave del siguiente. */
const forge = (at: number) => (links: Link[]): void => void ((links.at(at) as Link).signer = newKey().privateKey);

/** Con uno de estos motivos no se llega a saber qué clave se atestiguó. */
const WITHOUT_KEY: ReadonlySet<RejectionCode> = new Set<RejectionCode>([
  "broken_chain",
  "expired_certificate",
  "malformed_attestation",
  "misplaced_attestation",
  "missing_attestation",
  "not_yet_valid_certificate",
  "revoked_certificate",
  "unexpected_chain",
  "untrusted_root",
  "wrong_key_type",
]);

export const RECIPES: readonly Recipe[] = [
  // Los ocho casos del SOW 3 (D2).
  one("hardware_enforced", "El hardware impone que la llave se use una sola vez.", level("A")),
  one("software_enforced", "Lo impone Android.", level("B"), { attestation: SOFTWARE_LIMIT }),
  one("missing_usage_limit", "La llave se puede usar sin límite.", rejected("missing_usage_limit"), { attestation: { hardware: HARDWARE } }),
  one("wrong_challenge", "La llave se creó para otro bolsillo.", rejected("wrong_challenge"), { attestation: { challenge: Buffer.alloc(32, 9) } }),
  one("untrusted_root", "La cadena acaba en otra raíz.", rejected("untrusted_root"), { alter: (links) => void ((links.at(-1) as Link).key = newKey()) }),
  one("expired_certificate", "La llave de atestación se renueva por internet y su certificado venció.", rejected("expired_certificate"), {
    alter: (links) => expire(links[1]),
  }),
  one("revoked_key", "La llave de atestación está en la lista de revocación.", rejected("revoked_certificate"), {
    alter: (links) => void ((links[1] as Link).serial = `0${REVOKED_SERIAL}`),
  }),
  one("wrong_app", "La llave la creó otra app.", rejected("wrong_app"), {
    attestation: { software: [[709, appId(["com.otra.app"], [RAIZ_APP.signingDigest])]] },
  }),

  // Quién firmó cada certificado, y qué trae la cadena.
  one("forged_key", "El certificado de la llave no lo firmó la llave de atestación.", rejected("broken_chain"), { alter: forge(0) }),
  one("forged_attestation_key", "El certificado de la llave de atestación no lo firmó el siguiente.", rejected("broken_chain"), { alter: forge(1) }),
  one("forged_intermediate", "El primer certificado intermedio no lo firmó el siguiente.", rejected("broken_chain"), { alter: forge(2) }),
  one("forged_google_intermediate", "El certificado que cuelga de la raíz no lo firmó la raíz.", rejected("broken_chain"), { alter: forge(3) }),
  one("forged_root", "La raíz lleva la clave buena, pero no la firmó esa clave.", rejected("untrusted_root"), { alter: forge(-1) }),
  one("other_issuer", "El certificado de la llave está bien firmado, pero dice que lo emitió otro.", rejected("broken_chain"), {
    alter: (links) => void ((links[0] as Link).issuer = [["CN", "otro emisor"]]),
  }),
  one("not_yet_valid_certificate", "La llave de atestación aún no vale.", rejected("not_yet_valid_certificate"), {
    alter: (links) => void ((links[1] as Link).from = new Date("2027-02-01T00:00:00Z")),
  }),
  one("missing_attestation", "El certificado de la llave no trae la extensión de la atestación.", rejected("missing_attestation"), {
    alter: (links) => void ((links[0] as Link).attestations = []),
  }),
  one("misplaced_attestation", "La extensión está en el certificado de la llave y también en el siguiente.", rejected("misplaced_attestation"), {
    alter: (links) => void ((links[1] as Link).attestations = [...(links[0] as Link).attestations]),
  }),
  one("repeated_attestation", "La extensión está dos veces en el certificado de la llave.", rejected("misplaced_attestation"), {
    alter: (links) => void (links[0] as Link).attestations.push(...(links[0] as Link).attestations),
  }),
  one("repeated_usage_limit", "El hardware dice dos veces el límite de usos.", rejected("malformed_attestation"), {
    attestation: { hardware: [...HARDWARE_LIMIT, ...LIMIT] },
  }),

  // Lo demás que mira el verificador.
  one("strongbox", "La llave y su atestación son de StrongBox.", level("A"), { attestation: { level: 2 } }),
  one("factory_key", "La llave de atestación es de fábrica.", level("A"), { kind: "factory" }),
  one("expired_factory_key", "La llave de atestación es de fábrica y su certificado venció: Google pide aceptarla.", level("A", "expired_factory_certificate"), {
    kind: "factory",
    alter: (links) => expire(links[1]),
  }),
  one("wrong_app_signature", "Otra app que se llama igual, firmada con otra llave.", rejected("wrong_app"), {
    attestation: { software: [[709, appId([RAIZ_APP.packageName], ["cd".repeat(32)])]] },
  }),
  one("two_app_signatures", "La app está firmada con la llave de RAÍZ y con otra.", rejected("wrong_app"), {
    attestation: { software: [[709, appId([RAIZ_APP.packageName], [RAIZ_APP.signingDigest, "cd".repeat(32)])]] },
  }),
  one("shared_app", "La llave es de dos apps que comparten usuario.", rejected("wrong_app"), {
    attestation: { software: [[709, appId([RAIZ_APP.packageName, "com.otra.app"], [RAIZ_APP.signingDigest])]] },
  }),
  one("missing_app", "Android no dice qué app creó la llave, y lo que diga la lista del hardware no cuenta.", rejected("wrong_app"), {
    attestation: { hardware: [...HARDWARE_LIMIT, ...GOOD_APP.filter(([tag]) => tag === 709)], software: [] },
  }),
  one("ambiguous_usage_limit", "El límite está en las dos listas.", rejected("ambiguous_usage_limit"), {
    attestation: { software: [...LIMIT, ...GOOD_APP] },
  }),
  one("no_uses", "La llave no se puede usar ninguna vez.", rejected("wrong_usage_limit"), { attestation: { hardware: [...HARDWARE, [405, int(0)]] } }),
  one("two_uses", "La llave se puede usar dos veces.", rejected("wrong_usage_limit"), { attestation: { hardware: [...HARDWARE, [405, int(2)]] } }),
  one("two_uses_by_android", "Android deja usar la llave dos veces.", rejected("wrong_usage_limit"), {
    attestation: { hardware: HARDWARE, software: [[405, int(2)], ...GOOD_APP] },
  }),
  one("software_attestation", "La llave no está en ningún hardware seguro.", rejected("wrong_security_level"), { attestation: { level: 0 } }),
  one("mixed_security_levels", "La atestación es del hardware seguro, y la llave no.", rejected("wrong_security_level"), { attestation: { keyMintLevel: 0 } }),
  one("two_secure_hardwares", "La atestación es del TEE, y la llave, de StrongBox.", rejected("wrong_security_level"), {
    attestation: { level: 1, keyMintLevel: 2 },
  }),
  one("bootloader_unlocked", "El teléfono tiene el cargador desbloqueado.", rejected("bootloader_unlocked"), {
    attestation: { hardware: withHardware(704, rootOfTrust(false, 0)) },
  }),
  one("boot_not_verified", "El teléfono arrancó un sistema que firma su dueño.", rejected("boot_not_verified"), {
    attestation: { hardware: withHardware(704, rootOfTrust(true, 1)) },
  }),
  one("boot_failed", "El arranque del teléfono no pasó la verificación.", rejected("boot_not_verified"), {
    attestation: { hardware: withHardware(704, rootOfTrust(true, 3)) },
  }),
  one("unlocked_phone", "Un teléfono desbloqueado de verdad: ni cargador ni arranque.", rejected("bootloader_unlocked", "boot_not_verified"), {
    attestation: { hardware: withHardware(704, rootOfTrust(false, 2)) },
  }),
  one("missing_root_of_trust", "Cómo arrancó el teléfono lo dice Android, y no el hardware.", rejected("missing_root_of_trust"), { attestation: saidByAndroid(704) }),
  one("imported_key", "La llave se importó: pudo quedar una copia fuera.", rejected("key_not_generated_in_hardware"), {
    attestation: { hardware: withHardware(702, int(2)) },
  }),
  one("origin_by_android", "Que la llave nació en el hardware lo dice Android, y no el hardware.", rejected("key_not_generated_in_hardware"), {
    attestation: saidByAndroid(702),
  }),
  one("no_purpose", "La llave no dice para qué sirve.", rejected("wrong_purpose"), { attestation: { hardware: withHardware(1, set()) } }),
  one("other_purpose", "La llave también sirve para acordar claves.", rejected("wrong_purpose"), {
    attestation: { hardware: withHardware(1, set(int(2), int(6))) },
  }),
  one("purpose_by_android", "Que la llave solo firma lo dice Android, y no el hardware.", rejected("wrong_purpose"), { attestation: saidByAndroid(1) }),
  one("other_curve", "La llave es P-384.", rejected("wrong_key_type"), { alter: (links) => void ((links[0] as Link).key = newKey("secp384r1")) }),
  one("extended_chain", "La llave firmó el certificado de otra inventada, con la extensión que quiso.", rejected("unexpected_chain"), {
    alter: (links) => void links.unshift({ ...(links[0] as Link), key: newKey() }),
  }),
  one("extended_factory_chain", "Lo mismo, con una llave de atestación de fábrica: la cadena mide lo que una renovable.", rejected("unexpected_chain"), {
    kind: "factory",
    alter: (links) => {
      links.unshift({ ...(links[0] as Link), key: newKey() });
      (links[1] as Link).attestations = [];
    },
  }),
  {
    name: "two_levels",
    why: "Dos llaves del mismo bolsillo, cada una con su nivel.",
    keys: [{ expected: level("A") }, { attestation: SOFTWARE_LIMIT, expected: level("B") }],
  },
  {
    name: "one_bad_key",
    why: "Una llave rechazada deja al bolsillo entero sin recibos.",
    keys: [{ expected: level("A") }, { attestation: { hardware: HARDWARE }, expected: rejected("missing_usage_limit") }],
  },
];

/** Lo que dice el verificador de una llave, en el archivo de vectores. */
export interface VectorKey extends KeyResult {
  publicKey: string | null;
}

/** El contenido del archivo de vectores, con llaves nuevas. */
export function buildAttestVectors() {
  const root: Link = { ...(linksOf("remote", Buffer.alloc(0)).at(-1) as Link), subject: [["CN", "RAIZ raiz de prueba"]] };
  const linksFor = ({ kind = "remote", attestation = {}, alter }: KeyRecipe): Link[] => {
    const links = linksOf(kind, keyDescription({ challenge: CHALLENGE, software: GOOD_APP, ...attestation }));
    links[links.length - 1] = { ...root };
    alter?.(links);
    return links;
  };
  const keyOf = ({ reasons, ...expected }: KeyResult, [own]: readonly Link[]): VectorKey => ({
    ...expected,
    reasons,
    publicKey: reasons.some((reason) => WITHOUT_KEY.has(reason)) ? null : pointOf((own as Link).key.publicKey),
  });
  return {
    format: "raiz-attest-vectors/1",
    notes: [
      "Lo escribe `npm run attest:vectors`. No se edita a mano.",
      "Cada caso es el paquete de atestación de un bolsillo (en base64) y lo que dice de él el verificador.",
      "En `reasons`, un fallo de la cadena, o una extensión que no se entiende, da un solo motivo. De lo que declara la llave se dan todos. El orden no importa.",
      "`publicKey` es la clave atestiguada: 65 bytes sin comprimir, en hexadecimal. Es `null` si la cadena no vale o la clave no es P-256.",
      "La raíz es de prueba: su llave privada no se guarda. Se comporta como la RSA de Google, de la que cuelgan llaves de fábrica que valen vencidas.",
      "La especificación es docs/protocol/pocket-envelope-v1.md, en el monorepo.",
    ],
    root: (issue([root])[0] as Buffer).toString("base64"),
    date: TEST_NOW.toISOString(),
    revocationList: { entries: { [REVOKED_SERIAL]: { status: "REVOKED", reason: "KEY_COMPROMISE" } } },
    app: RAIZ_APP,
    pocket: POCKET,
    challenge: CHALLENGE.toString("hex"),
    cases: RECIPES.map(({ name, why, keys }) => {
      const chains = keys.map(linksFor);
      return {
        name,
        why,
        accepted: keys.every(({ expected }) => expected.result !== "rejected"),
        keys: keys.map(({ expected }, i) => keyOf(expected, chains[i] as Link[])),
        bundle: bundleOf(chains.map(issue)).toString("base64"),
      };
    }),
  };
}
