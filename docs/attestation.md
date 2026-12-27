# Verificar la atestación de un bolsillo

Un bolsillo del pago diferido guarda llaves que firman una sola vez. Quién impone ese límite lo dice el teléfono en la atestación de cada llave: una cadena de certificados que acaba en Google. El verificador la comprueba y da un nivel a cada llave:

| Nivel | Qué quiere decir |
|---|---|
| **A** | El hardware del teléfono impone que la llave firme una sola vez |
| **B** | Lo impone Android: hay que fiarse del sistema operativo |
| **rejected** | Falta la prueba, no se puede comprobar o se contradice. El bolsillo no recibe ningún recibo |

Las reglas y los formatos están en la [especificación](https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md#6-la-atestación-de-las-llaves). El código es una librería, [`src/attest/`](../src/attest/verify.ts), que usa la orden de aquí.

## Usarlo

No hacen falta la base de datos, un relayer ni ninguna clave. Solo Node 24 y red para descargar la lista de revocación de Google:

```bash
raiz-relayer attest verify paquete.bin --contract C… --pocket <64 caracteres hex>
```

`paquete.bin` es el paquete de atestación del bolsillo, tal como lo define la especificación. El contrato y el bolsillo dicen con qué reto se tienen que haber creado las llaves; con `--challenge` se da el reto directamente. Las demás opciones están en `raiz-relayer --help`. En [`docs/evidencia/attest_2026-12-26`](evidencia/attest_2026-12-26/README.md) hay tres paquetes de teléfonos reales para probar.

El informe sale en JSON por la salida estándar, y un resumen, por la de errores.

| Sale con | Cuándo |
|---|---|
| 0 | Todas las llaves tienen nivel |
| 1 | Alguna se rechaza, o no se pudo descargar la lista de revocación |
| 2 | La orden está mal escrita |
| 4 | No se pudo leer un archivo. La salida estándar queda vacía |

La orden no mira el bolsillo en la cadena de bloques. Para saber que el paquete es el suyo hay que comparar dos cosas con lo que devuelve `status` en el contrato: `bundleSha256` con `attestation_hash`, y el `publicKey` de cada llave con el de su índice.

## El informe

```json
{
  "format": "raiz-attest/1",
  "accepted": true,
  "reasons": [],
  "keys": [
    {
      "index": 0,
      "result": "B",
      "reasons": [],
      "warnings": [],
      "publicKey": "049428c5…12e6a3b6",
      "securityLevel": "TrustedEnvironment",
      "provisioning": "remote",
      "root": "google-ec-p384"
    }
  ],
  "bundleSha256": "d881aa90…8178486d",
  "challenge": "c4b9531e…2e1079ca",
  "app": { "packageName": "com.raiz.app", "signingDigest": "be90e9b9…7f6f0b65" },
  "date": "2026-12-27T03:21:23.965Z",
  "roots": "google-2026-12-26",
  "revocationList": { "sha256": "b51893e2…35ad2d0a", "size": 1828 },
  "live": true
}
```

| Campo | Qué dice |
|---|---|
| `accepted` | Si todas las llaves tienen nivel. Con una rechazada, el bolsillo entero no recibe recibos |
| `reasons` | Por qué se rechaza el paquete, si no se llegó a mirar cada llave |
| `keys[].result` | `A`, `B` o `rejected` |
| `keys[].reasons` | Todos los [motivos](#motivos) del rechazo. Cada uno, con un código y un mensaje |
| `keys[].warnings` | Lo que hay que saber aunque la llave valga. Hoy, solo `expired_factory_certificate` |
| `keys[].publicKey` | La clave atestiguada: 65 bytes sin comprimir. `null` si no se llegó a comprobar |
| `keys[].provisioning` | De dónde sacó el teléfono la llave con la que atestigua: `factory`, de fábrica, o `remote`, de Google por internet |
| `date` | La fecha con la que se miraron los certificados |
| `roots` | Qué versión de las [raíces](#raíces) |
| `revocationList` | Con qué lista. `null` si no se descargó |
| `live` | `true` si se verificó con la fecha y la lista de ese momento |

Los códigos y los campos se pueden ampliar, no renombrar. Si algo cambia de sentido, cambia `format`.

## Motivos

| Código | Qué pasó |
|---|---|
| `malformed_bundle` | El paquete no se puede leer |
| `revocation_list_unavailable` | La lista de revocación no se pudo descargar o leer. Sin ella no se acepta nada |
| `malformed_certificate` | Un certificado no se puede leer, o trae bytes de más |
| `untrusted_root` | La cadena no acaba en una raíz de Google |
| `broken_chain` | Un certificado no lo firmó el siguiente |
| `unexpected_chain` | La cadena no tiene la forma de las que da Android |
| `expired_certificate`, `not_yet_valid_certificate` | Un certificado está fuera de plazo |
| `revoked_certificate` | Google revocó un certificado de la cadena |
| `missing_attestation`, `misplaced_attestation`, `malformed_attestation` | La extensión de la atestación falta, está donde no debe o no se entiende |
| `wrong_key_type` | La clave no es P-256 |
| `wrong_challenge` | La llave se creó para otro bolsillo |
| `wrong_security_level` | La llave o su atestación no son del hardware seguro |
| `missing_root_of_trust`, `bootloader_unlocked`, `boot_not_verified` | No consta cómo arrancó el teléfono, tiene el cargador desbloqueado o arrancó un sistema sin verificar |
| `wrong_app` | La llave la creó otra app, o la misma con otra firma |
| `key_not_generated_in_hardware` | La llave se importó: pudo quedar una copia fuera |
| `wrong_purpose` | La llave sirve para algo más que firmar |
| `missing_usage_limit`, `ambiguous_usage_limit`, `wrong_usage_limit` | El límite falta, está en las dos listas o no es de un uso |

## Repetir una verificación

Los certificados que un teléfono renueva por internet duran unas semanas. Para repetir una verificación vieja se da la fecha con `--at` y, si se guardó, la lista de revocación de ese día con `--revocation-list`. El informe sale con `live: false`: dice qué habría salido entonces, no si la llave vale hoy.

## Raíces

Están en [`config/attestation-roots/`](../config/attestation-roots/), copiadas de <https://android.googleapis.com/attestation/root>, y su SHA-256 está fijado en [`src/attest/roots.ts`](../src/attest/roots.ts), con los pasos para cambiarlas. Son tres: la RSA de siempre y dos más nuevas, ECDSA P-384 y ML-DSA-87.

De la RSA cuelgan llaves de atestación que los teléfonos traen de fábrica. [Google pide seguir aceptándolas](https://developer.android.com/privacy-and-security/security-key-attestation#expired_factory_keys) cuando sus certificados vencen: valen, con el aviso `expired_factory_certificate`.

## Vectores

[`docs/vectors/raiz-attest-v1.json`](vectors/raiz-attest-v1.json) trae paquetes firmados con una raíz de prueba y lo que tiene que decir de cada uno un verificador: los ocho casos del SOW 3 y los demás motivos que dependen de lo que declara el teléfono. Los escribe `npm run attest:vectors`.

## Lo que no dice

- **Que el teléfono no tenga un fallo.** Si alguien saca la llave de atestación de un teléfono, sus atestaciones falsas pasan hasta que Google la revoque.
- **Que Android cumpla en el nivel B.** Un fallo del sistema que dé permisos de administrador basta para firmar dos veces.
- **Nada de un sistema que no sea el del fabricante.** Un teléfono con otro Android, aunque tenga el cargador bloqueado, se rechaza: no consta como verificado.
