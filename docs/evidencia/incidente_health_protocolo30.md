# Incidente: `/v1/health` en 503 desde el Protocolo 30

Revisión sin culpables. Detectado y corregido en diciembre de 2026 (relayer 0.3.1).

## Qué se vio

El 7 de diciembre de 2026, con el relayer 0.3.0 desplegado en Fly:

```
GET https://raiz-relayer.fly.dev/v1/live    → 200 { "ok": true, "uptimeSeconds": … }
GET https://raiz-relayer.fly.dev/v1/health  → 503
{ "ok": false, "error": { "code": "RPC_UNREACHABLE", "message": "El RPC de Stellar no responde.",
                          "retryable": true, "details": { "stage": "networkInfo" } } }
```

El proceso estaba vivo y el RPC público de testnet respondía con normalidad a cualquier otro
cliente. El mensaje decía lo contrario de lo que pasaba.

## Impacto

- La app 0.4.0 consulta `/v1/health` en una sola pantalla, la de rendimiento del fondo (vault):
  quedó en modo lectura con el aviso "relayer no disponible".
- Faucet, registro de comercio y residencia llaman a sus `POST` sin consultar el health. Si esos
  flujos siguieron funcionando con el SDK anterior **no se comprobó**; lo cubren la sonda y la
  prueba posterior al despliegue (abajo).
- Las lecturas de la app no pasan por el relayer: saldos y comercios siguieron apareciendo.

Desde cuándo: no hay registro propio. Testnet votó el upgrade al Protocolo 30 el 3 de noviembre de
2026 a las 17:00 UTC ([calendario de upgrades](https://stellar.org/protocol-upgrades)) y el fallo es
determinista a partir del primer ledger de ese protocolo. Nadie lo vio hasta el 7 de diciembre.

## Causa raíz

`/v1/health` obtenía el último ledger con `rpc.getLatestLedger()`. El SDK de JavaScript no devuelve
ahí la respuesta tal cual: decodifica en cada llamada la cabecera (`LedgerHeader`) y los metadatos
del cierre (`LedgerCloseMeta`). El Protocolo 30 (CAP-88, tiempo de cierre en milisegundos) añade dos
variantes a `StellarValue.ext`, que forma parte de la cabecera, y el SDK fijado en el lockfile
(`@stellar/stellar-sdk` 17.0.1, de agosto de 2026) no las conoce: lanza al decodificar.
`networkInfo()` convertía cualquier excepción en "El RPC de Stellar no responde".

SDF lo había avisado para este upgrade: actualizar el SDK antes de la votación, porque cambia el
formato de la cabecera del ledger.

## Evidencia

**Sin red, reproducible en este repo.** Una cabecera de Protocolo 30 (`ledgerVersion = 30`,
`scpValue.ext = STELLAR_VALUE_SIGNED_MS`), decodificada con cada versión del SDK:

| `@stellar/stellar-sdk` | Publicado | `xdr.LedgerHeader.fromXdr(…)` |
|---|---|---|
| 17.0.1 (desplegado) | 2026-08-25 | ✘ `LedgerHeader.scpValue.ext.v: unknown enum value 3` |
| 17.2.1 | 2026-10-01 | ✘ mismo error |
| 17.3.0 | 2026-10-21 | ✔ |
| 17.4.0 | 2026-10-25 | ✔ |
| 17.5.0 (desde la 0.3.1) | 2026-12-02 | ✔ |

La cabecera es sintética (bytes de relleno) y está fijada en `test/reads.test.ts`.

**Contra testnet, desde GitHub Actions.** Ver la sección "Evidencia en CI" al final.

## Por qué no se detectó antes

1. Los tests unitarios usan un RPC falso: nada en CI hablaba con la red real, así que un cambio de
   protocolo no podía poner nada en rojo.
2. Ninguna alerta miraba `/v1/health`. El chequeo de Fly apunta, a propósito, a `/v1/live`.
3. El health dependía de decodificar XDR que no necesita: solo usaba el número de ledger.
4. El error no distinguía "el RPC no contesta" de "contesta algo que no entiendo".
5. El SDK estaba fijado en una versión anterior al protocolo y nada lo hacía visible.

## Arreglo (0.3.1)

| Capa | Cambio |
|---|---|
| Decodificación | `@stellar/stellar-sdk` 17.5.0 |
| Health sin XDR | `networkInfo()` usa `getHealth` + `getNetwork`, JSON plano. Un SDK desfasado ya no puede tumbar el health |
| Diagnóstico | `details.reason`: `network`, `rpc_error`, `unexpected_response`; `network_mismatch` (500) si el RPC es de otra red. El log lleva el motivo real, también cuando el SDK rechaza con un objeto plano |
| Visibilidad | `protocolVerified` en `/v1/health` y un `warn` por cada protocolo nuevo que anuncie la red |
| Regresión | Tests: el health no llama a `getLatestLedger`; la cabecera de Protocolo 30 se decodifica con el SDK instalado |
| Detección | `npm run sonda` y el workflow `sonda`: en cada PR, en cada push a `main` y a diario contra testnet, sin secretos |

## Qué queda por hacer tras fusionar

1. Desplegar: `fly deploy --ha=false -a raiz-relayer`.
2. Comprobar `GET /v1/health`: `ok: true`, `version: "0.3.1"`, `protocolVersion: 30`,
   `protocolVerified: true`, `signerAuthorized: true`.
3. Un `POST /v1/faucet` real desde la app (o `scripts/smoke.sh` con una dirección con trustline):
   es la primera transacción firmada por el relayer desde el upgrade.
4. Mirar el resultado del workflow `sonda` en `main`: su último bloque mide el TTL de la instancia
   y del código de cada contrato.

## Lo que este arreglo no cubre

- `submit.ts` conserva una llamada a `getLatestLedger()` como respaldo, solo si `getTransaction` no
  trae `latestLedgerCloseTime`. Tolera el fallo (sigue esperando hasta el deadline) y con el SDK
  17.5.0 funciona; se retira al reescribir la recuperación de envíos.
- La sonda prueba lecturas y simulación, no una transacción firmada: eso requiere la clave del
  relayer y sigue siendo `npm run test:it`.
