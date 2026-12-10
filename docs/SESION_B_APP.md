# Notas para la sesión B — migrar la app Android al relayer

Estas notas son para quien reemplace, en `Protocolo_Raiz/android`, las llamadas que hoy firman con
`walletManager.demoAdminKeyPair()` por llamadas HTTP a `raiz-relayer`. El contrato completo de
endpoints está en [`docs/api.md`](api.md); aquí solo va lo que afecta al código Kotlin.

## 1. Cliente HTTP (`data/relayer/RelayerClient.kt`, Ktor)

- **Base URL**: `BuildConfig.RELAYER_URL` (desde `local.properties`, default = servicio desplegado).
- **Sin cabecera de autenticación** (relayer ≥ 0.3.0): no hay API key y el APK no necesita ninguna
  credencial para llamar. Hasta la 0.2.0 los POST exigían `x-raiz-app-key:
  ${BuildConfig.RELAYER_APP_KEY}`; los APK que aún la envían siguen funcionando porque el relayer la
  ignora, y una versión nueva de la app debe dejar de llevarla.
- **`content-type: application/json`**, body ≤ 8 KB (413 `PAYLOAD_TOO_LARGE` si no).
- **Timeout HTTP del cliente ≥ 95 s** (`requestTimeoutMillis = 95_000`, y `socketTimeoutMillis`
  igual). El relayer serializa una cola y cada job tiene un deadline de 70 s (`JOB_DEADLINE_MS`)
  más hasta 15 s de la request al RPC que estuviera en vuelo al vencer (`RPC_REQUEST_TIMEOUT_MS`),
  con propagación RPC y reintentos internos; el tope duro del job es 90 s (`JOB_TIMEOUT_MS`). Un
  timeout de 30 s en la app cortaría respuestas válidas. Muestra spinner con texto tipo
  "Firmando en la red… puede tardar hasta un minuto y medio".
- **`idempotency-key`**: genera un `UUID.randomUUID()` **por intento de usuario** (no por request
  HTTP) y reutilízalo en los reintentos automáticos de ese intento. Así, si la app pierde la
  respuesta por red, el reintento devuelve **lo que pasó con esa operación** en vez de disparar una
  segunda transacción. Desde la 0.4.0 esto se guarda en la base del relayer: vale también si el
  relayer se reinició entre medias, y durante 24 h desde que la operación terminó. Misma key con
  body distinto → 422 `IDEMPOTENCY_MISMATCH`.
  Un error deja la key libre (el reintento con la misma key vuelve a ejecutar), **salvo
  `503 TX_TIMEOUT` con `details.txHash`**: hay una transacción firmada que todavía puede aplicarse.
  Ante ese error la app debe **reintentar con la misma key** pasados unos segundos —el relayer le
  pregunta a la red y responde lo que pasó: el `200` con ese hash, `TX_FAILED`, `TX_EXPIRED` o, si
  aún no se sabe, el mismo `TX_TIMEOUT` con el mismo hash— o consultar el hash. Nunca repetir la
  operación con una key nueva: sería una segunda transacción.
- El faucet (`method`), el canje de invitación y register devuelven `txHash` + `ledger`: guárdalos
  para la evidencia del SOW (`docs/evidencia_sow/d1/`).

## 2. Envelope y mapeo a `RaizResult` / `RaizErrorCode`

Toda respuesta es `{ ok: true, txHash, ledger, ... }` o
`{ ok: false, error: { code, message, retryable, details? } }`. `error.message` ya viene en
español y es apto para mostrar al usuario; `error.retryable` indica si tiene sentido un botón
"Reintentar" con la misma request.

`RaizErrorCode` hoy tiene: `INSUFFICIENT_BALANCE, INSUFFICIENT_POINTS, OUT_OF_STOCK,
NOT_A_RESIDENT, ALREADY_VOTED, PROPOSAL_CLOSED, QUORUM_NOT_REACHED, UNAUTHORIZED, NETWORK_ERROR,
SIMULATION_FAILED, PARSE_ERROR, NOT_FOUND, UNKNOWN`. **Propuesta: añadir `RATE_LIMITED`** (la app no
tiene guard "ya fondeado"; el 429 será el error más frecuente del faucet y merece su propio
mensaje/UI con cuenta atrás).

| HTTP | `error.code` | Tratamiento sugerido en la app |
|---|---|---|
| 200 | — | `RaizResult.Success(txHash)` |
| 409 | `ALREADY_RESIDENT` | **Éxito idempotente**: exactamente como hoy `SorobanClient.mintResident` trata `AlreadyResident (#5)`. No mostrar error. En el canje (relayer ≥ 0.4.0) el código **no** se gasta: sigue libre. |
| 403 | `INVITE_REQUIRED` | (0.4.0) Solo lo da `POST /v1/mint-resident`, que está retirado: la app tiene que canjear un código (§ 7). Mostrar `error.message`. |
| 400 | `INVITE_MALFORMED` | (0.4.0) El código está incompleto o mal escrito. Mostrarlo junto al campo; no gasta ningún intento. |
| 404 | `INVITE_NOT_FOUND` | (0.4.0) Bien formado, pero nadie lo emitió. "Revisa el código." Cuenta como canje rechazado de esa red. |
| 410 | `INVITE_REVOKED`, `INVITE_EXPIRED`, `INVITE_ISSUER_RETIRED` | (0.4.0) El código ya no vale: hay que pedir otro. No reintentar. |
| 409 | `INVITE_ALREADY_REDEEMED` | (0.4.0) Lo canjeó otra dirección. Pedir otro. No reintentar. |
| 409 | `INVITE_IN_USE` | (0.4.0) Otra dirección lo está canjeando ahora. Reintentable (`retryable: true`) pasados unos segundos. |
| 409 | `MERCHANT_EXISTS` | El comercio ya está registrado; el relayer NO sobrescribe. Tratar como éxito si el address es el propio (ya eres comercio) o mostrar "este comercio ya existe". |
| 404 | `ACCOUNT_NOT_FOUND` | La G… no existe en la red → llamar **friendbot primero** y reintentar (flujo de onboarding). Con una C…: la smart account **no está desplegada** → desplegarla primero (el faucet solo paga a contratos que existen). `NOT_FOUND`. |
| 422 | `NO_TRUSTLINE` | La G… no tiene trustline USDC → **crear la trustline antes** (como hace hoy la app) y reintentar. `SIMULATION_FAILED` o un código nuevo `NO_TRUSTLINE` si se quiere UI específica. |
| 422 | `TRUSTLINE_DEAUTHORIZED` | Raro en testnet. `UNAUTHORIZED`. |
| 404 | `BARRIO_NOT_FOUND`, `BARRIO_ADMIN_NOT_SET` | Datos de barrio incoherentes con el deploy vigente (deployments.json desactualizado en assets). `NOT_FOUND`. |
| 422 | `CONTRACT_ERROR` | `details.contract` ∈ {pool, yield_adapter, blend_pool}, `details.contractCode`, `details.name?`. Para Yield: `INSUFFICIENT_LIQUIDITY` → mensaje de colchón; `INSUFFICIENT_SHARES` → nada que retirar. Default `SIMULATION_FAILED`. |
| 429 | `RATE_LIMITED` | `RATE_LIMITED` (nuevo). Usar `details.retryAfterSeconds` (también header `Retry-After`) para mostrar "vuelve a intentarlo en N min". Desde la 0.3.0 hay además cupos diarios por IP: `details.limit` (y el mensaje) terminan en `de esta red/IP` cuando se agotó el de la red del usuario —desde otra red sí podría— o en `global` cuando no queda cupo para nadie hasta las 00:00 UTC. |
| 400 | `VALIDATION_ERROR` | Bug de la app (body mal formado). `PARSE_ERROR`; loguear `details`. |
| 413 | `PAYLOAD_TOO_LARGE` | `PARSE_ERROR`. |
| 422 | `IDEMPOTENCY_MISMATCH` | Bug de reutilización de UUID. `UNKNOWN`. |
| 502 | `UNAUTHORIZED_ADMIN` | Relayer mal configurado (no es admin, o desde la 0.2.0 su clave no está autorizada para firmar por la cuenta admin: `details.txResult = txBadAuth`). `UNAUTHORIZED`; no reintentar. |
| 502 | `TX_FAILED` | La tx se aplicó con fallo (`details.txResult`). `SIMULATION_FAILED`. |
| 503 | `FAUCET_EMPTY` | Sin USDC en el admin → mensaje "faucet agotado, avisa al equipo". `INSUFFICIENT_BALANCE`. |
| 503 | `RPC_UNREACHABLE`, `QUEUE_FULL` | `NETWORK_ERROR`, reintentable. |
| 503 | `RESTORE_REQUIRED` | TTL vencido en Blend (solo vault). `NETWORK_ERROR`, reintentable tras reseed. |
| 503 | `TX_TIMEOUT` | Trae `details.txHash`: hay una tx firmada que **puede aplicarse después**. Reintentar con la MISMA key devuelve lo que pasó en la cadena (el `200` con ese hash en cuanto se aplica) y NO re-firma. No repetir con key nueva. Si `txHash` es `null` no salió nada y sí es seguro reintentar. `NETWORK_ERROR`. |
| 503 | `TX_EXPIRED` | (0.4.0) La tx caducó sin aplicarse: no pasó nada en la cadena. `NETWORK_ERROR`, reintentable, también con la misma key. |
| 503 | `TX_OUTCOME_UNKNOWN` | (0.4.0) El relayer no pudo determinar si la tx se aplicó (`details.txHash`). **No reintentar**: la revisa quien opera el relayer. `UNKNOWN`, con un mensaje del tipo "no sabemos si se aplicó; revisa tu saldo y avisa al equipo". |
| 500 | `INTERNAL` | `UNKNOWN`. |
| — | fallo de red / timeout Ktor | `NETWORK_ERROR`. |

El `401 UNAUTHORIZED_APP` (API key incorrecta) dejó de existir con la key, en el relayer 0.3.0: el
mapeo que tenga la app para ese código es inofensivo, ya nunca llega.

## 3. `GET /v1/health` como feature-flag

Llamar al arrancar (o al entrar en el flujo admin) y cachear ~1 min:

- `ok == true` → usar el relayer. Además:
  - `faucet.enabled == false` → ocultar/deshabilitar el botón de faucet (admin sin USDC).
  - `faucet.remainingToday == 0` → idem, con mensaje "cupo diario agotado".
  - `vaultEndpoints == false` → dejar la pantalla **Yield en solo lectura** (ver §5).
  - `contracts.*` debe coincidir con el `deployments.json` de `assets/`; si no, avisar en log (deploy desfasado).
- `ok == false` (503 `RPC_UNREACHABLE`) o error de red → mostrar el flujo admin como no disponible.
  No hay fallback local: el APK release ya no lleva la clave admin.
- Desde la 0.2.0 del relayer el JSON trae además `signer` (clave pública con la que firma el
  relayer) y `signerAuthorized` (`true` / `false` / `null`). Son diagnóstico para quien opera: la
  app no los necesita (`RelayerJson` ignora claves desconocidas) y `admin` sigue siendo la cuenta.
- Desde la 0.3.0 `limits` trae además `faucetPerIpDaily`, `registerPerIpDaily`, `mintPerIpDaily` y
  `vaultPerIpDaily` (cupos diarios por IP). Son enteros, como el resto: `Map<String, Int>` los
  decodifica sin cambios en la app.
- Desde la 0.4.0 `limits` ya **no** trae `mintPerIpDaily` y trae `redeemFailuresPerIpPerHour`; la
  app no lee ninguna clave de `limits` por su nombre, así que no le afecta. El JSON trae además dos
  objetos para quien opera, `invites` y `audit`, que `RelayerJson` ignora. Uno sí le sirve a la
  app: `invites.enabled == false` significa que ese relayer no canjea códigos.
- `/v1/health` corta la consulta a RPC/Horizon a los 8 s: la app puede usar un timeout corto
  (~10 s) SOLO para esta llamada. Existe también `GET /v1/live` (`{ ok, uptimeSeconds }`, sin red):
  es el liveness del proxy de Fly, **no** un feature-flag; la app no lo necesita.

## 4. Faucet: cómo llega el USDC

- Destino **G…** → el relayer envía un **`payment` clásico** de `USDC:GATALTGT…` (`method: "payment"`).
  Aparece en Horizon `/accounts/{G}/payments`, así que el historial actual de la app
  (`HorizonStream`) lo muestra sin cambios.
- Destino **C…** (smart account / passkey) → **SAC `transfer`** (`method: "sac_transfer"`).
  No sale en `/payments` de Horizon; se ve en los eventos del contrato SAC (como hoy con
  `fundContractUsdc`). **Solo si la smart account ya está desplegada**: el relayer comprueba que
  el contrato existe y, si no, responde `404 ACCOUNT_NOT_FOUND`. En el onboarding con passkey hay
  que desplegar la smart account ANTES de pedir el faucet (una C… solo derivada no recibe nada).
- Monto: `amountStroops` como string (`"200000000"` = 20 USDC, 7 decimales). Asset en `asset`.
- Límite: 1 por address cada 10 min, 10/día por IP (desde la 0.3.0) y 50/día global. La app **no**
  tiene guard "ya fondeado": gestiona el 429 con `retryAfterSeconds`.

## 5. Vault (`YieldViewModel.deposit()` / `withdrawAll()`)

Los dos consumidores del admin que el plan original no listaba:

- `deposit()` → `POST /v1/vault/deposit { barrioId, amountStroops }` (string decimal i128).
- `withdrawAll()` → `POST /v1/vault/redeem { barrioId, shares }`; las `shares` las lee la app
  (`yield_adapter.shares_of`) y las manda como string.
- Si `health.vaultEndpoints == false` (relayer sin `VAULT_ENDPOINTS_ENABLED=true`, que desde la
  0.5.0 es lo que hay por defecto), las rutas responden 404 `NOT_FOUND`: la pantalla Yield debe quedar en **solo lectura** (APY, posiciones)
  sin botones de depositar/retirar. Estos endpoints son una extensión fuera del SOW y se pueden
  apagar sin romper D1.

## 6. Checklist de cierre (D1)

> Es la lista con la que se cerró el entregable D1, contra el relayer 0.2.0. El punto 2 habla del
> mint directo, que el relayer 0.4.0 retiró: ver § 7.

1. `BuildConfig.RELAYER_URL` desde `local.properties`. (Hasta el relayer 0.2.0, también
   `BuildConfig.RELAYER_APP_KEY`; desde la 0.3.0 no hay API key.)
2. Call-sites migrados: `BecomeMerchantViewModel` (register), verificación de residente
   (mint), faucet de bienvenida (`fundContractUsdc`), `YieldViewModel` (vault).
3. `DEMO_ADMIN_SECRET` fuera de `build.gradle.kts`; `demoAdminKeyPair()` borrado de `WalletManager`
   y de todos sus usos. `DEMO_TOURIST_SECRET` / `DEMO_RESIDENT_SECRET` se quedan.
4. `versionName 0.2.0`, `versionCode 2`.
5. APK release descomprimido: `grep -rE "S[A-Z0-9]{55}"` = 0 y la G… del admin
   (`GBLS7PL5…`) tampoco hardcodeada (solo puede venir de `deployments.json` en assets).
6. Regresión en dispositivo físico (Motorola G04) de los 3 flujos + hashes a `docs/evidencia_sow/d1/`.

## 7. Residente por invitación (relayer ≥ 0.4.0)

`POST /v1/mint-resident` está retirado: responde siempre `403 INVITE_REQUIRED`. La app 0.4.0
publicada lo sigue llamando y muestra el mensaje del servidor, que pide actualizar y conseguir un
código. La versión nueva canjea un código de invitación:

```jsonc
POST /v1/invites/redeem
req  { "code": "04HMA-SW9NF-6YY09-38NKM", "address": "G…|C…" }
200  { "ok": true, "txHash": "…", "ledger": n, "territoryId": "<hex64>" }
```

- **La app ya no elige barrio.** El territorio sale de la invitación y vuelve en `territoryId`: con
  eso se pinta el barrio (o se lee con `getResident`, como hoy).
- **El código se manda como lo escribió la persona.** El relayer acepta guiones, espacios,
  minúsculas y `I`/`L`/`O` por `1`/`0`. Si la app quiere avisar de un error de tecleo antes de
  llamar, puede validar el símbolo de control con los vectores de
  [`docs/vectors/raiz-invite-v1.json`](vectors/raiz-invite-v1.json); no es obligatorio, y un
  `400 INVITE_MALFORMED` no gasta nada.
- **No hace falta `idempotency-key`**: esta ruta no la lee. Repetir el mismo código con la misma
  dirección devuelve lo que pasó con ese canje, también tras un `TX_TIMEOUT` o si el relayer se
  reinició. El reintento automático es, tal cual, la misma petición.
- **El código es un secreto de un solo uso.** No va a `Log`, ni a analítica, ni a un informe de
  errores, y no se guarda después del `200`. Con el teclado: sin autocorrección ni sugerencias, que
  aprenden lo que se escribe.
- **Límites.** Diez canjes rechazados en una hora desde la misma red devuelven `429 RATE_LIMITED`
  (`details.limit` termina en `desde esta red/IP`) también con un código bueno; los canjes que
  salen bien no cuentan. El tope global es el de credenciales del día (`limits.mintDaily`).
- **Si `health.invites.enabled == false`**, ese relayer no tiene llave de operador activa y no
  canjea: conviene decirlo en la pantalla en vez de dejar que falle.
- Los errores nuevos están en la tabla del § 2.
