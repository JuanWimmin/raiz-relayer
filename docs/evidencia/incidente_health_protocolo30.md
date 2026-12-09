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

**Contra testnet, desde GitHub Actions** (8 de diciembre de 2026, 00:52 UTC). Un workflow temporal
repitió desde un runner las llamadas que hacía el health de la 0.3.0, con el SDK desplegado y con
el nuevo ([ejecución 47957666136](https://github.com/JuanWimmin/raiz-relayer/actions/runs/47957666136);
GitHub conserva los registros 90 días, por eso se copia aquí la salida):

```
@stellar/stellar-sdk 17.0.1 · 2026-12-08T00:52:40.187Z
getNetwork: OK {"friendbotUrl":"https://friendbot.stellar.org/","passphrase":"Test SDF Network ; September 2015","protocolVersion":30}
getHealth: OK {"status":"healthy","latestLedger":6133502,"latestLedgerCloseTime":"1796691159","oldestLedger":6012543,"oldestLedgerCloseTime":"1796086361","ledgerRetentionWindow":120960}
getLatestLedger: FALLA XdrError: LedgerHeader.scpValue.ext.v: unknown enum value 3

@stellar/stellar-sdk 17.5.0 · 2026-12-08T00:52:44.813Z
getNetwork: OK {"friendbotUrl":"https://friendbot.stellar.org/","passphrase":"Test SDF Network ; September 2015","protocolVersion":30}
getHealth: OK {"status":"healthy","latestLedger":6133503,"latestLedgerCloseTime":"1796691164","oldestLedger":6012544,"oldestLedgerCloseTime":"1796086366","ledgerRetentionWindow":120960}
getLatestLedger: OK {"sequence":6133503,"protocolVersion":30,"ext":"stellarValueSignedMs"}
```

Con el SDK desplegado el RPC responde a todo y lo único que falla es la decodificación del ledger:
la causa queda confirmada contra la red. Lo que no se pudo leer son los registros de la máquina de
Fly; la línea `rpc: fallo de red` de esos días debería llevar ese mismo error.

**La versión nueva contra testnet.** El workflow `sonda` de este cambio
([ejecución 47957727289](https://github.com/JuanWimmin/raiz-relayer/actions/runs/47957727289)):
`GET /v1/health` de la 0.3.1 → `200`, `ok: true`, `protocolVersion: 30`, `protocolVerified: true`,
`faucet.enabled: true`; `Pool.get_merchant` por simulación → `MerchantNotFound (#4)`, es decir, el
camino de simulación también decodifica bien.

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

## Hallazgo aparte: los contratos v1 están archivados

La misma sonda midió el TTL de la instancia y del código de los cinco contratos de `deployments`:
los diez están **archivados** (el RPC los devuelve con `liveUntilLedgerSeq = 0`). La app sigue
mostrando saldos y comercios porque, desde el Protocolo 23, la simulación restaura virtualmente lo
archivado; pero la primera transacción real que toque cada contrato pagará su restauración, y lo
restaurado vuelve con el TTL mínimo de la red, que en testnet son 7 días (`minPersistentTtl =
120960`; el máximo son 180 días, `maxEntryTtl = 3110400`; cadencia medida, 5,000 s por ledger).

Cuánto es "pagar": la simulación de `Pool.list_barrios()`, la lectura más simple del Pool, declara
3 entradas por restaurar (instancia, código y la lista de territorios) y una tarifa de recursos de
33 282 297 stroops, 3,33 XLM
([ejecución 47958342046](https://github.com/JuanWimmin/raiz-relayer/actions/runs/47958342046)).
Un pago toca además Rewards, el comercio y el territorio, así que el primero costaría más.

No lo causa ni lo arregla este cambio: restaurar y extender es una tarea aparte, que no necesita la
clave del admin porque `RestoreFootprint` y `ExtendFootprintTTL` los puede enviar cualquier cuenta.

## Lo que este arreglo no cubre

- `submit.ts` conserva una llamada a `getLatestLedger()` como respaldo, solo si `getTransaction` no
  trae `latestLedgerCloseTime`. Tolera el fallo (sigue esperando hasta el deadline) y con el SDK
  17.5.0 funciona; se retira al reescribir la recuperación de envíos.
- La sonda prueba lecturas y simulación, no una transacción firmada: eso requiere la clave del
  relayer y sigue siendo `npm run test:it`.
