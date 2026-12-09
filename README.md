# raiz-relayer — Admin Relayer de RAÍZ (Stellar testnet)

Servicio HTTP open-source que **firma server-side los flujos admin** de
[RAÍZ](https://github.com/JuanWimmin) — registro de comercios, soulbound de residentes, faucet de
USDC y movimientos del vault — para que el **APK release ya no lleve la clave admin**.

Es el entregable **D1 "Admin Relayer"** del SOW con Instaward. Solo funciona contra **testnet** y
se niega a arrancar con cualquier otra red.

Es un **servicio público de testnet**, como friendbot: la app no manda credenciales (desde la 0.3.0
no hay API key) y lo que acota el abuso son **cupos del lado del servidor** (ver
[Límites y cupos](#límites-y-cupos)). La excepción, desde la 0.4.0, es la credencial de residente:
solo se emite al canjear un **código de invitación**, y los códigos los emite el operador con una
llave propia (ver [Invitaciones](#invitaciones)).

> **Sucesor previsto:** este relayer es un puente pragmático. En la fase **F3 (custodia comunal)**
> del roadmap la autoridad admin pasa a un esquema multisig/comunitario y este servicio deja de ser
> necesario. Nada de lo que hay aquí pretende ser seguridad de mainnet (ver
> [Modelo de amenazas](#modelo-de-amenazas-testnet-honesto) y
> [Camino a mainnet](#camino-a-mainnet-autenticación-por-wallet)).

---

## Por qué existe

Hasta la v0.1 de la app, los flujos que exigen `admin.require_auth()` en los contratos
(`Pool.register_merchant`, `Governance.mint_resident`, el faucet de USDC y
`Pool.deposit_idle_to_vault / redeem_from_vault`) se firmaban **dentro del APK** con
`DEMO_ADMIN_SECRET`. Cualquiera que descompilara el APK obtenía la clave admin del protocolo.

Con el relayer:

- la clave que firma por el admin vive **solo** en la variable de entorno `RELAYER_ADMIN_SECRET` del servidor;
- la app llama a un endpoint JSON, sin ninguna credencial, y recibe el `txHash`;
- el APK release se verifica sin secretos (`grep -rE "S[A-Z0-9]{55}"` = 0).

**Cuenta admin ≠ clave que firma.** La *cuenta* admin es la `G…` de `deployments.admin`
(`GBLS7PL5…`): los contratos la guardan como admin, es el origen de todas las transacciones y no
cambia. La *clave* con la que firma el relayer puede ser la maestra de esa cuenta o un firmante
autorizado de ella. Desde la [rotación del 2026-10-04](#runbook-rotación-de-la-clave-del-admin) es un
firmante (`GB42NCO6…`): la maestra —la que viajó en el APK 0.1.0— tiene peso 0 y ya no firma nada.

## Arquitectura en 10 líneas

1. **Node 24 + TypeScript ESM**, **Fastify 5**, **`@stellar/stellar-sdk` 17** (≥ 17.3 para el Protocolo 30; RPC + Horizon), zod, pino.
2. **Público, salvo el operador**: `GET /v1/live`, `GET /v1/health`, `GET /v1/events` y los `POST` de la app no piden credenciales (desde la 0.3.0 no hay API key); el abuso se acota con los cupos del punto 4. Las rutas `/v1/operator/*` —emitir, consultar y revocar [invitaciones](#invitaciones)— van firmadas con una llave del operador, de la que el relayer solo tiene la parte pública.
3. Validación zod estricta de bodies (≤ 8 KB) → **preflights** (existencia de cuenta/contrato, trustline, `get_merchant`, balance del admin).
4. **Cupos durables** (tabla `quota_windows` de SQLite): por IP y día en faucet, registro y vault; por IP y hora para los canjes de invitación rechazados; por address (faucet 1/10 min) y diarios UTC globales por endpoint; sobreviven a un reinicio. El limitador por IP y minuto (60/min) sigue en memoria. La IP [no se guarda ni se escribe en un log](#la-ip-del-cliente): la clave es su seudónimo del día.
5. **Cola serializada** (`SerialQueue`): una transacción a la vez porque hay **una** cuenta admin = **un** sequence number.
6. Pipeline único `submit()`: simulate → assemble → sign → send → poll, con deadline de 70 s (y 15 s por request al RPC) y reintentos ante propagación RPC. **Política anti doble gasto:** cada sobre firmado se escribe en el [diario de tareas](#diario-de-tareas) antes de enviarse, y mientras no se sepa qué pasó con él no se firma ningún otro. Como mucho hay un segundo sobre por tarea, y solo si consta que el primero no se aplicó: la red lo rechazó al recibirlo o lo cerró en un ledger con fallo.
7. **Allowlist de 6 contratos** (`pool, governance, treasury, rewards, yield_adapter, usdc_sac` de `config/deployments.testnet.json`); cualquier otro `contractId` se rechaza.
8. Errores de contrato **atribuidos al contrato que falló** (eventos de diagnóstico), porque los códigos numéricos colisionan entre Pool, Governance, adapter y SAC.
9. `idempotency-key` opcional y **durable**: cada operación aceptada es una tarea del [diario](#diario-de-tareas), en la base de datos. Reintentar con la misma key devuelve lo que pasó en la cadena —también después de un reinicio o de matar el proceso— durante 24 h desde que la tarea terminó; las peticiones concurrentes comparten la promesa. Con un sobre en vuelo la respuesta es `TX_TIMEOUT` con su `txHash` y **no se re-firma**.
10. Logs pino [sin datos de quien llama](#qué-se-escribe-en-los-logs): de una petición, el método, la ruta registrada y el seudónimo de la IP; nunca la IP, la URL, las cabeceras ni el cuerpo. Con `redact` para cualquier campo que huela a secreto.

---

## Endpoints

Base: `/v1`. Todos JSON (`content-type: application/json`), body ≤ 8 KB (64 KB en las rutas del
operador).

**Sin autenticación para la app:** ningún endpoint de la app pide credenciales (no hay API key).
Las únicas rutas con credenciales son las del operador, `/v1/operator/*`: van
[firmadas](#rutas-del-operador-firmadas) y sin una firma válida responden `401`.
Todas las rutas —también `GET /v1/live`, `GET /v1/health`, `GET /v1/events`, las del operador y las inexistentes: un
404 cuenta— están bajo el limitador por IP y minuto, y cada `POST` de la app tiene además sus
[cupos](#límites-y-cupos).

**Idempotencia (opcional, durable):** header `idempotency-key` (≤ 64 chars). Cada operación que
pasa la validación y los preflights queda registrada como una tarea en la base de datos
([diario de tareas](#diario-de-tareas)), y reintentar con la misma key devuelve **lo que pasó con
esa tarea**, no una ejecución nueva:

| La tarea… | Reintento con la misma key |
|---|---|
| se aplicó | la misma respuesta `200`, durante 24 h (`IDEMPOTENCY_TTL_MS`) contadas desde que terminó |
| está corriendo en este proceso | espera la misma promesa (no se firma dos veces) |
| dejó un sobre firmado del que aún no se sabe el resultado | el relayer le pregunta a la red y responde lo que pasó: el `200` con ese hash si se aplicó, `502 TX_FAILED` si se aplicó con fallo, `503 TX_EXPIRED` si caducó sin aplicarse y, si sigue sin saberse, `503 TX_TIMEOUT` con el **mismo** `details.txHash`. Nunca re-firma |
| falló de forma definitiva y no dejó nada en vuelo | la key queda libre: la operación se ejecuta de nuevo |
| no se pudo determinar | `503 TX_OUTCOME_UNKNOWN`, no reintentable, hasta que quien opera la cierre ([runbook](#runbook-una-tarea-en-revisión)) |

Misma key con body distinto → `422 IDEMPOTENCY_MISMATCH`. La key vale por endpoint. Todo esto sale
de la base y no de la memoria: vale igual después de un reinicio, de un redeploy o de un `SIGKILL`.

Un error deja la key libre (un `RPC_UNREACHABLE`, un `RATE_LIMITED`, un `TX_FAILED`… se pueden
reintentar con la misma key y vuelven a ejecutarse), **salvo cuando hay un sobre firmado cuyo
resultado no se conoce**. Ahí la respuesta es siempre `503 TX_TIMEOUT` con `details.txHash`, diga lo
que diga el error que cortó la petición: el envelope puede aplicarse todavía, y re-firmar con una
secuencia nueva sería doble gasto (p. ej. dos `deposit_idle_to_vault`). La app debe reintentar **con
la misma key** al cabo de unos segundos —recibirá lo que pasó en la cadena— o consultar ese hash
(RPC `getTransaction`); nunca repetir la operación con una key nueva. Un `TX_TIMEOUT` con
`txHash: null` significa que no salió nada y sí es seguro reintentar: la cola venció antes de
firmar, o (`details.stage: "pending"`) el relayer espera el resultado del sobre de otra operación y
no firma ninguno más hasta tenerlo.

Sin `idempotency-key` la tarea se registra igual —el diario es lo que impide el doble envío— pero
el cliente no tiene con qué preguntar por ella: tras un `TX_TIMEOUT` con hash solo le queda consultar
el hash.

`POST /v1/invites/redeem` no lee esta cabecera: la llave de un canje es el par (código, dirección),
y repetirlo devuelve siempre lo que pasó con ese canje.

### Envelope

```jsonc
// éxito
{ "ok": true, "txHash": "<hex64>", "ledger": 4365434, ...extras }
// error (nunca se devuelve el sim.error crudo)
{ "ok": false, "error": { "code": "…", "message": "…(español)", "retryable": false, "details": { … } } }
```

### HTTP ↔ `error.code`

| HTTP | `error.code` | Cuándo |
|---|---|---|
| 400 | `VALIDATION_ERROR` | body inválido (`details` con el campo) |
| 400 | `INVITE_MALFORMED` | el código de invitación no tiene la forma de uno o su símbolo de control no cuadra (un error de tecleo). No se busca ni cuenta como intento |
| 401 | `OPERATOR_UNAUTHORIZED` | una ruta `/v1/operator/*` sin firma válida. Siempre con el mismo mensaje; el motivo va al log |
| 403 | `INVITE_REQUIRED` | `POST /v1/mint-resident`: desde la 0.4.0 la credencial solo se emite canjeando una invitación |
| 404 | `INVITE_NOT_FOUND` | código bien formado que nadie emitió |
| 404 | `BARRIO_NOT_FOUND` | Pool #6 |
| 404 | `BARRIO_ADMIN_NOT_SET` | Governance #4 |
| 404 | `ACCOUNT_NOT_FOUND` | faucet a G… sin crear (Horizon 404 / SAC #6) → "usa friendbot primero"; faucet a C… cuyo contrato no está desplegado |
| 404 | `NOT_FOUND` | ruta inexistente (o `/v1/vault/*` con `VAULT_ENDPOINTS_ENABLED=false`) |
| 409 | `ALREADY_RESIDENT` | Governance #5: la dirección ya tiene credencial. En el canje lo detecta la lectura previa, y el código no se gasta |
| 409 | `MERCHANT_EXISTS` | preflight `get_merchant`: ya registrado, no se sobrescribe |
| 409 | `INVITE_ALREADY_REDEEMED` | el código ya lo canjeó otra dirección |
| 409 | `INVITE_IN_USE` | otra dirección lo está canjeando ahora mismo. **Reintentable**: si ese canje no se completa, el código vuelve a quedar libre |
| 409 | `INVITE_ALREADY_ISSUED` | (operador) alguno de los hashes del lote ya estaba emitido; no se emite ninguno (`details.alreadyIssued`) |
| 410 | `INVITE_REVOKED` | el operador revocó el código |
| 410 | `INVITE_EXPIRED` | el código venció |
| 410 | `INVITE_ISSUER_RETIRED` | se retiró la llave del operador que lo emitió |
| 413 | `PAYLOAD_TOO_LARGE` | body > 8 KB (> 64 KB en las rutas del operador) |
| 422 | `NO_TRUSTLINE` | G… sin trustline USDC (preflight Horizon / `op_no_trust` / SAC #13) |
| 422 | `TRUSTLINE_DEAUTHORIZED` | SAC #11 |
| 422 | `IDEMPOTENCY_MISMATCH` | misma `idempotency-key`, body distinto |
| 422 | `CONTRACT_ERROR` | otro error de contrato; `details.contract`, `details.contractCode`, `details.name?` |
| 429 | `RATE_LIMITED` | `details.retryAfterSeconds` + header **`Retry-After`**. En los cupos de los `POST`, `details.limit` (y el mensaje) dicen cuál se agotó: `… de esta red/IP` (el diario de tu IP), `… global` (el diario de todos), `faucet por address` o `canjes rechazados desde esta red/IP` |
| 502 | `UNAUTHORIZED_ADMIN` | El relayer no puede actuar como admin (mal configurado): #3 en Pool/Governance/adapter, o la red rechaza su firma (`txBadAuth` / `opBadAuth`) porque la clave de `RELAYER_ADMIN_SECRET` no está autorizada para firmar por la cuenta admin (`details.txResult`, `details.admin`, `details.signer`) → [rotación](#runbook-rotación-de-la-clave-del-admin) |
| 502 | `TX_FAILED` | tx aplicada con fallo; `details.txResult` |
| 503 | `FAUCET_EMPTY` | balance USDC del admin < monto → [runbook](#runbook-re-fondear-el-faucet) |
| 503 | `RPC_UNREACHABLE` | RPC/Horizon caídos o sin responder a tiempo (`/v1/health` corta a los 8 s; cada request al RPC a los `RPC_REQUEST_TIMEOUT_MS`). En `/v1/health`, `details.reason` dice por qué ([tabla](#get-v1health-público-cache-10-s)) |
| 503 | `QUEUE_FULL` | cola > `QUEUE_CAP` (20) |
| 503 | `RESTORE_REQUIRED` | TTL vencido en entradas de Blend (vault) |
| 503 | `TX_TIMEOUT` | Hay un envelope firmado del que todavía no se sabe el resultado; `details.txHash` — **puede aplicarse después**. Reintentar con la misma `idempotency-key` devuelve lo que pasó en la cadena y nunca re-firma. Con `txHash: null` no salió nada: la cola venció antes de firmar, o (`details.stage: "pending"`) el relayer espera el resultado del sobre de otra operación |
| 503 | `TX_EXPIRED` | El envelope caducó sin aplicarse (`details.txHash`): no pasó nada en la cadena. Reintentable, también con la misma key |
| 503 | `TX_OUTCOME_UNKNOWN` | No se pudo determinar si el envelope se aplicó (`details.txHash`, `details.jobId`). **No reintentable**: la tarea queda en revisión hasta que quien opera la cierre ([runbook](#runbook-una-tarea-en-revisión)) |
| 503 | `RELAYER_RESTARTED` | El relayer se reinició antes de firmar nada por esa operación. Es el código con el que la tarea queda anotada en el diario (`jobs list`); hoy ninguna respuesta HTTP lo lleva, porque su key queda libre y el reintento se ejecuta de nuevo |
| 500 | `INTERNAL` | error no clasificado, o relayer mal desplegado: la cuenta admin no existe en la red, o `RPC_URL` es de otra red que `NETWORK` (`details.reason: "network_mismatch"`) |

`retryable: true` solo en `RATE_LIMITED`, `RPC_UNREACHABLE`, `QUEUE_FULL`, `TX_TIMEOUT`, `RESTORE_REQUIRED`,
`TX_EXPIRED`, `RELAYER_RESTARTED` e `INVITE_IN_USE`. `TX_OUTCOME_UNKNOWN` es un 503 **no** reintentable: no se sabe
si se aplicó, y repetir la operación podría ejecutarla dos veces.

### `GET /v1/live` (público, sin red)

```jsonc
200 { "ok": true, "uptimeSeconds": 123 }
```

**Liveness**: "el proceso responde". No consulta Stellar, no tiene caché y nunca devuelve 503.
Es lo que sondean el `[[http_service.checks]]` de `fly.toml` y el `HEALTHCHECK` del Dockerfile.
**No lo use la app** como feature-flag: no dice nada del estado de la red.

### `GET /v1/health` (público, cache 10 s)

```jsonc
200 { "ok": true, "network": "testnet", "protocolVersion": 30, "protocolVerified": true, "admin": "GBLS7PL5…",
      "signer": "GB42NCO6…", "signerAuthorized": true,
      "contracts": { "pool": "…", "governance": "…", "treasury": "…", "rewards": "…", "yield_adapter": "…", "usdc_sac": "…" },
      "faucet": { "enabled": true, "amountStroops": "200000000", "adminUsdcStroops": "3412750000", "remainingToday": 50 },
      "limits": { "faucetPerAddressMinutes": 10, "faucetDaily": 50, "registerDaily": 20, "mintDaily": 20, "vaultDaily": 20,
                  "faucetPerIpDaily": 10, "registerPerIpDaily": 10, "vaultPerIpDaily": 20, "redeemFailuresPerIpPerHour": 10 },
      "vaultEndpoints": true, "queue": { "pending": 0 }, "jobs": { "inFlight": 0, "needsReview": 0 },
      "invites": { "enabled": true, "audience": "testnet:GBLS7PL5…", "rejected": { "malformed": 0, "unknown": 0 } },
      "audit": { "count": 42, "head": "<hex64>" },
      "events": { "enabled": true, "throughLedger": 6155229, "gaps": 0 },
      "version": "0.3.1", "uptimeSeconds": 123 }
503 { "ok": false, "error": { "code": "RPC_UNREACHABLE", "message": "…", "retryable": true,
                              "details": { "stage": "networkInfo", "reason": "network" } } }
```

**Feature-flag** de la app: `ok` (relayer + Stellar operativos), `faucet.enabled` y
`vaultEndpoints` para mostrar u ocultar botones. Devuelve **503 `RPC_UNREACHABLE` cuando RPC/Horizon
fallan o tardan más de 8 s** (el error no se cachea; el siguiente GET reintenta). Por eso el proxy
NO sondea esta ruta: una caída de Stellar debe verse como `ok:false`, no como "relayer muerto".

**Cómo lee la red** (desde la 0.3.1). Con dos llamadas al RPC cuya respuesta es JSON plano,
`getHealth` y `getNetwork`, más la cuenta admin en Horizon. A propósito **no** usa
`getLatestLedger`: el SDK decodifica ahí la cabecera y los metadatos del ledger, y un SDK anterior
al protocolo de la red lanza al encontrar un tipo que no conoce. Así dejó de responder este endpoint
cuando testnet pasó al Protocolo 30 ([incidente](docs/evidencia/incidente_health_protocolo30.md)).
Cuando la lectura de red falla, `details.reason` dice por qué, sin texto crudo de la red (ese va al
log):

| `details.reason` | HTTP · `code` | Qué pasó | Qué hacer |
|---|---|---|---|
| `network` | 503 · `RPC_UNREACHABLE` | El RPC no contestó: red, timeout o HTTP ≠ 2xx | Esperar; si dura, revisar `RPC_URL` y el estado del proveedor |
| `rpc_error` | 503 · `RPC_UNREACHABLE` | Contestó con un error JSON-RPC o no se declara `healthy` (nodo atrasado o arrancando) | Esperar; el log lleva el código y el mensaje del nodo |
| `unexpected_response` | 503 · `RPC_UNREACHABLE` | Contestó algo que esta versión no entiende | No se arregla sola: correr `npm run sonda` y actualizar el relayer |
| `network_mismatch` | 500 · `INTERNAL` | `RPC_URL` pertenece a otra red que `NETWORK` | Corregir el despliegue: en esa red todas las firmas serían inválidas |

Un fallo de Horizon llega como `details.stage: "horizon.loadAccount"`, sin `reason`.

`protocolVerified` dice si esta versión está **verificada** contra el protocolo que anuncia la red
(`VERIFIED_PROTOCOL` en `src/stellar/reads.ts`; hoy, 30). `false` no apaga nada —`ok` sigue en
`true`, porque la mayoría de los upgrades no rompe a los clientes— pero avisa a quien opera, también
con una línea `warn` en el log por cada protocolo nuevo, de que toca correr [la sonda](#tests) y,
si falla, actualizar `@stellar/stellar-sdk`. La app no usa este campo.

`limits` son los cupos configurados (no lo que queda): los tres `*PerIpDaily` son los diarios por
IP, y `redeemFailuresPerIpPerHour`, los canjes de invitación rechazados que se le admiten a una IP
en una hora. `mintPerIpDaily` salió en la 0.4.0, con el endpoint que acotaba; `mintDaily` son ahora
las credenciales que se emiten al día, por canje. Todos sus valores son **enteros**, y así deben
seguir: la app los lee como `Map<String, Int>` (admite claves nuevas y que falte alguna, no otros
tipos). `faucet.remainingToday` es lo que queda hoy del cupo **global** del faucet.

`invites` y `audit` son para quien opera (la app no los usa). `invites.enabled` dice si hay alguna
llave de operador activa: sin ninguna no se emiten códigos y los ya emitidos no se canjean.
`invites.audience` es la audiencia que el operador firma en cada petición: la red y la cuenta por
la que firma el relayer (la de `admin`, no la clave de `signer`). `invites.rejected` cuenta, desde que arrancó el proceso, los canjes rechazados que no
dejan evento de auditoría: códigos mal formados y códigos que nadie emitió. `audit` es el punto de
control del [registro de auditoría](#auditoría): cuántos eventos tiene y el hash del último. Quien
lo guarde fuera puede comprobar más tarde que nadie recortó ni reescribió la cadena.

`jobs` cuenta las tareas abiertas del [diario](#diario-de-tareas) (para quien opera; la app no usa
este campo): `inFlight`, las que tienen un sobre firmado del que aún no se sabe el resultado —lo
normal es 0, o 1 durante unos segundos—, y `needsReview`, las que el relayer no pudo determinar.
**`needsReview` distinto de cero pide una persona** ([runbook](#runbook-una-tarea-en-revisión)). Se
leen de la base en cada llamada, sin caché y sin red.

`events` resume el [índice de eventos](#índice-de-eventos) (para quien opera; la app no usa este
campo): `enabled` dice si este proceso lo está leyendo (`EVENT_INDEX_ENABLED`); `throughLedger`,
hasta qué ledger están leídas todas las fuentes —`null` mientras alguna no haya leído nada—; y
`gaps`, cuántos tramos hay anotados en los que puede faltar algo. Con el índice encendido,
`throughLedger` sube cada pocos segundos: **si se queda quieto, el índice no está leyendo**
([qué mirar](#cuando-una-fuente-se-detiene)). El detalle está en
[`GET /v1/events`](#get-v1events-público-sin-red). Se lee de la base en cada llamada, sin caché.

**Quién firma** (para quien opera; la app no usa estos campos): `admin` es la **cuenta** admin
(`deployments.admin`: origen de las transacciones y dueña del USDC del faucet). `signer` es la
clave pública con la que firma el relayer —la que deriva de `RELAYER_ADMIN_SECRET`: la maestra de
esa cuenta o un firmante suyo— y `signerAuthorized` dice si esa clave puede firmar por la cuenta
según el ledger:

| `signerAuthorized` | Significado |
|---|---|
| `true` | `signer` está entre los `signers` de la cuenta con peso suficiente |
| `false` | no lo está: p. ej. se retiró la clave con el relayer en marcha, sin redesplegar. Los POST responden `502 UNAUTHORIZED_ADMIN` |
| `null` | aún no se pudo verificar: Horizon no ha respondido a esa comprobación, ni al arrancar ni después |

Se comprueba [al arrancar](#verificación-del-firmante-al-arrancar) y se repite con cada lectura de
salud (misma caché de 10 s), así que sigue al ledger aunque los firmantes cambien con el relayer en
marcha. Una comprobación que falla no borra el último resultado verificado.

| | `/v1/live` | `/v1/health` |
|---|---|---|
| Quién la usa | Fly / Docker (proceso vivo) | La app (feature-flag) |
| Toca la red | No | Sí (RPC + Horizon, cache 10 s, tope 8 s) |
| 503 posible | Nunca | Sí, cuando cae Stellar |

### `GET /v1/events` (público, sin red)

Los pagos (`payment`, del Pool) y las ejecuciones de propuestas (`execution`, del Treasury) que el
relayer tiene en su [índice de eventos](#índice-de-eventos). Son datos que ya están en la cadena:
aquí salen decodificados, y siguen disponibles cuando el RPC, que conserva unos siete días, ya no
los tiene. Responde desde la base, sin ir a la red, así que contesta también cuando Stellar no lo
hace.

```jsonc
GET /v1/events?kind=payment&territoryId=ce4712…0001&limit=100

200 { "ok": true,
      "events": [
        { "id": "00231650…-0000000003", "kind": "payment", "schemaVersion": 1, "contractId": "CD775D33…",
          "ledger": 5393540, "closedAt": 1792991287, "txHash": "41619717…e559", "eventIndex": 3,
          "territoryId": "ce4712…0001",
          "payload": { "merchant": "GA7CDZDQ…", "amount": "7500000", "tip": "150000" } } ],
      "nextAfter": null,
      "throughLedger": 6155229, "complete": true,
      "sources": [ { "kind": "payment", "contractId": "CD775D33…", "schemaVersion": 1, "active": true,
                     "startLedger": 5380000, "lastLedger": 6155229, "updatedAt": 1796799796 } ],
      "gaps": [], "gapCount": 0 }
```

| Parámetro | Valores | Qué hace |
|---|---|---|
| `kind` | `payment` o `execution` | Solo ese tipo. `sources`, `gaps`, `throughLedger` y `complete` pasan a hablar solo de sus fuentes |
| `territoryId` | 64 caracteres hex | Solo los eventos de ese territorio (en v1, el barrio) |
| `after` | el `id` de un evento | Solo los posteriores a ese, en el orden de la cadena |
| `limit` | de 1 a 200 (por defecto, 100) | Cuántos eventos como mucho |

Los cuatro son opcionales. Un parámetro que no esté en la tabla, o con otro formato, es un
`400 VALIDATION_ERROR`.

**De cada evento:** `id` es el que le da el RPC —19 dígitos con el ledger, la transacción y la
operación, un guion y 10 dígitos con el número del evento— y ordena los eventos como la cadena.
`closedAt` es el cierre de su ledger, en segundos Unix, y `eventIndex`, su posición entre los
eventos de su transacción. `payload` depende del tipo:

| `kind` | `payload` |
|---|---|
| `payment` | `merchant` (el comercio que cobró), `amount` y `tip` |
| `execution` | `proposalId`, `amount` y `recipient` (quien recibió los fondos) |

Los montos van en stroops y, como todos los enteros de 64 bits o más, en un string decimal: igual
que en el resto de la API. **La dirección de quien pagó no está**: el evento de la cadena la trae y
el relayer no la guarda ni la sirve ([qué guarda](#qué-guarda)).

**Para leerlo todo y seguir al día:** pedir sin `after`; mientras `nextAfter` no sea `null`, repetir
con `after=<nextAfter>`; y más tarde, para ver lo nuevo, repetir con `after` igual al `id` del
último evento recibido. Así no se pierde ni se repite ninguno, porque solo se sirven eventos de
ledgers hasta `throughLedger`, que es hasta donde están leídas **todas** las fuentes de la consulta.
Lo que una fuente ya tenga de ledgers posteriores no sale hasta que las demás lleguen ahí, de modo
que nunca aparece más tarde un evento con un `id` anterior a uno ya servido. `throughLedger` es
`null` —y `events` viene vacío— mientras alguna fuente no haya leído nada.

**¿Está todo?** `sources` dice desde qué ledger responde cada fuente (`startLedger`) y hasta cuál
lleva leído (`lastLedger`). De antes de `startLedger` el índice no tiene nada, y no dice tenerlo.
`complete: true` significa que entre el `startLedger` de cada fuente y `throughLedger` no consta que
falte nada. Si falta, `complete` es `false` y `gaps` trae los tramos, con su motivo:

```jsonc
"complete": false, "gapCount": 1,
"gaps": [ { "kind": "payment", "contractId": "CD775D33…", "fromLedger": 5380000, "toLedger": 6034357,
            "reason": "retention", "detectedAt": 1796799796 } ]
```

`reason` es `retention` (el RPC ya no conservaba esos ledgers cuando el relayer fue a leerlos) o
`undecodable` (en ese ledger hay un evento que esta versión no supo leer); el detalle está en
[Huecos](#huecos). `gaps` trae como mucho 100, del ledger más antiguo al más reciente, y `gapCount`
es el total. `active: false` en una fuente dice que es de un despliegue anterior: lo que tiene se
sigue sirviendo, y ya no se lee. **Quien use estos datos para dar una cifra debe mirar `complete` y
`sources` antes de presentarla como un total.**

Público, como `/v1/health`, y solo bajo el limitador por IP y minuto. Sin caché: cada llamada lee
la base. **Sin CORS en la 0.4.0**: una página de otro origen todavía no puede leerlo desde el
navegador.

### `POST /v1/register-merchant` → `Pool.register_merchant(MerchantData)`

```jsonc
req  { "address": "G…|C…", "name": "Cafe Don Aurelio" /* 2..40 */, "barrioId": "<hex64>",
       "latE6": 10421500 /* [-90e6, 90e6] */, "lngE6": -75547800 /* [-180e6, 180e6] */,
       "category": "cafe|restaurante|artesania|tienda|cultura|hospedaje|otro" }
200  { "ok": true, "txHash": "…", "ledger": n, "merchant": { "address": "…", "barrioId": "…" } }
409  MERCHANT_EXISTS · 404 BARRIO_NOT_FOUND · 502 UNAUTHORIZED_ADMIN · 429 RATE_LIMITED
```

`verified = true` se fija server-side (como hacía la app). El contrato sobrescribe sin comprobar
existencia, por eso el preflight `get_merchant` devuelve `409` (re-registrar = intervención manual
del admin). Cupo: 10/día por IP · 20/día global.

### `POST /v1/invites/redeem` → `Governance.mint_resident(barrio_admin, resident, territorio)`

```jsonc
req  { "code": "04HMA-SW9NF-6YY09-38NKM", "address": "G…|C…" }
200  { "ok": true, "txHash": "…", "ledger": n, "territoryId": "<hex64>" }
400  INVITE_MALFORMED · 404 INVITE_NOT_FOUND · 410 INVITE_REVOKED | INVITE_EXPIRED | INVITE_ISSUER_RETIRED
409  INVITE_ALREADY_REDEEMED | INVITE_IN_USE (reintentable) | ALREADY_RESIDENT
404  BARRIO_ADMIN_NOT_SET · 502 UNAUTHORIZED_ADMIN · 429 RATE_LIMITED
```

Desde la 0.4.0 es la única forma de obtener la credencial de residente. **El territorio sale de la
invitación**, no de la petición: quien canjea no elige barrio. El relayer actúa como
`barrio_admin = GBLS7PL5…` (la cuenta admin; el seed la configura como admin de los 3 barrios).
Soulbound: nunca hay `transfer`.

- **El código se acepta como lo teclea una persona**: con o sin guiones y espacios, en mayúsculas o
  minúsculas, y con `I` o `L` por `1` y `O` por `0` ([formato](#el-código)). Si no tiene la forma
  de un código, o su símbolo de control no cuadra, responde `400 INVITE_MALFORMED` sin buscarlo y
  sin contarlo como intento.
- **Repetir es seguro.** El mismo código con la misma dirección devuelve el resultado de ese canje,
  también después de un reinicio y sin `idempotency-key`. Con otra dirección: `409 INVITE_IN_USE`
  mientras el primer canje está en curso (reintentable: si no se completa, el código vuelve a quedar
  libre) y `409 INVITE_ALREADY_REDEEMED` después.
- **Un código, una credencial.** Con peticiones simultáneas para el mismo código, una sola llega a
  la red.
- **Si la dirección ya es residente**, responde `409 ALREADY_RESIDENT` antes de reservar nada: el
  código no se gasta y sirve para otra persona.
- **El código es al portador.** Quien lo tiene elige la dirección. El relayer no comprueba que quien
  canjea controle esa dirección, ni que sea la persona a quien se le dio el código.
- **Sin llaves de operador.** En un relayer que nunca tuvo una llave en `OPERATOR_KEYS` esta ruta
  responde `404 NOT_FOUND`, como cualquier ruta que no existe.

Cupos: 20 credenciales al día en total (`RATE_MINT_DAILY`) y 10 canjes **rechazados** por IP y hora
(`REDEEM_FAILURES_PER_IP_PER_HOUR`); los canjes que salen bien no gastan el segundo. Ver
[Límites y cupos](#límites-y-cupos).

### `POST /v1/mint-resident` (retirado en la 0.4.0)

Responde siempre `403 INVITE_REQUIRED`, llegue lo que llegue, con un mensaje que la app 0.4.0
muestra tal cual. La ruta se conserva, en vez de dar 404, por esa app, que la sigue llamando. No
hay configuración que la reabra: con llaves de operador o sin ellas, la emisión anónima de
credenciales está cerrada.

### Rutas del operador (firmadas)

```jsonc
POST /v1/operator/invites          req { "territoryId": "<hex64>", "expiresAt": 1798761600, "codeHashes": ["<hex64>", …] }
                                   200 { "ok": true, "batchId": "<hex16>", "count": n }     409 INVITE_ALREADY_ISSUED
GET  /v1/operator/invites          ?batchId= &issuerKeyId= &status=issued|reserved|redeemed|revoked &after= &limit=
                                   200 { "ok": true, "invites": [ { "id", "batchId", "territoryId", "issuerKeyId", "issuerActive",
                                         "status", "expired", "issuedAt", "expiresAt", "residentAddress", "redeemedAt",
                                         "txHash", "ledger", "revokedAt", "revokedBy" }, … ],
                                         "counts": { "issued", "reserved", "redeemed", "revoked", "expired" }, "nextAfter": n | null }
POST /v1/operator/invites/revoke   req { "ids": [n, …] } | { "batchId": "…" } | { "issuerKeyId": "…" } | { "all": true }
                                   200 { "ok": true, "revoked": n, "inFlight": n, "unchanged"?: [n, …] }
401  OPERATOR_UNAUTHORIZED         sin firma válida; siempre el mismo cuerpo
```

Lo normal es no llamarlas a mano: las usa [`raiz-relayer invites`](#invitaciones).

- **La emisión recibe hashes, nunca códigos.** Los códigos se generan en la máquina del operador
  y aquí sube `SHA-256("raiz-invite-v1\0" || código)` de cada uno: hasta 500 por lote, con
  `expiresAt` entre 5 minutos y 90 días. El cuerpo es estricto —un campo de más se rechaza—, así
  que la API no tiene dónde poner un código en claro. Repetir exactamente el mismo lote devuelve la
  misma respuesta sin emitir dos veces; cualquier otro solapamiento es `409` y no se emite nada.
- **La consulta devuelve metadatos**: nunca un código, que el relayer no tiene, ni su hash.
  `counts` cuenta todo lo que cumple el filtro de lote y de llave, no solo la página; `expired`,
  cuántas de las `issued` ya vencieron.
- **Revocar** afecta a lo que no esté canjeado. `inFlight` son las que tenían un canje en curso:
  quedan revocadas si ese canje no llega a aplicarse. `unchanged` (solo con `ids`) son las que no
  cambiaron: no existen, ya estaban canjeadas o ya estaban revocadas.
- Las fechas de estas rutas van en **segundos Unix**.

**La firma.** Cada petición lleva cuatro cabeceras:

| Cabecera | Contenido |
|---|---|
| `x-raiz-key-id` | el id de la llave, como está en `OPERATOR_KEYS` |
| `x-raiz-timestamp` | segundos Unix |
| `x-raiz-nonce` | 16 bytes al azar en base64url, sin relleno |
| `x-raiz-signature` | la firma, en base64 |

Lo que se firma, como mensaje de Stellar
([SEP-53](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0053.md): lleva su
prefijo de dominio y no sirve como firma de una transacción), son siete líneas separadas por `\n`:

```
raiz-relayer-operator-v1
<audiencia>              <red>:<cuenta admin>; la que publica /v1/health en invites.audience
<MÉTODO>
<ruta con su query>
<timestamp>
<nonce>
<SHA-256 en hex del cuerpo exacto>
```

El relayer comprueba, en este orden: que la llave conste, esté activa y sea para invitaciones; que
el timestamp esté a menos de 120 segundos de su reloj; la firma; y que ese nonce no se haya usado
(el nonce se guarda solo después de verificar la firma: una petición sin autenticar no llena la
tabla). La audiencia impide reusar una petición en otro despliegue; el método, la ruta y el hash
del cuerpo, usar la firma para otra cosa; el timestamp y el nonce, repetirla. Como la firma cubre
los bytes exactos del cuerpo, estas rutas no lo interpretan hasta haberla verificado. Vector de
referencia: `test/operator/auth.test.ts`.

### `POST /v1/faucet` → 20 USDC de Blend (`FAUCET_AMOUNT_STROOPS`)

```jsonc
req  { "address": "G…|C…" }
200  { "ok": true, "txHash": "…", "ledger": n, "amountStroops": "200000000",
       "asset": "USDC:GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56", "method": "payment|sac_transfer" }
404  ACCOUNT_NOT_FOUND · 422 NO_TRUSTLINE · 422 TRUSTLINE_DEAUTHORIZED · 503 FAUCET_EMPTY · 429 RATE_LIMITED
```

- `G…` → op **`payment` clásica** (aparece en Horizon `/payments`, que es lo que lee el historial de la app).
- `C…` → **SAC `transfer(admin, C…, i128)`** sobre `usdc_sac`, **solo si la smart account está
  desplegada** (el preflight comprueba que el contrato existe en la red; si no, `404
  ACCOUNT_NOT_FOUND`). Una C… derivada pero aún no desplegada no recibe faucet: la app debe
  desplegar la smart account primero.

Cupo: 1 por address cada 10 min · 10/día por IP · 50/día global.

### `POST /v1/vault/deposit` y `POST /v1/vault/redeem` (extensión fuera del SOW)

Necesarios para la pantalla Yield (`YieldViewModel`), que también firmaba como admin.
`VAULT_ENDPOINTS_ENABLED=true` por defecto; con `false` responden `404 NOT_FOUND`.

```jsonc
deposit req { "barrioId": "<hex64>", "amountStroops": "20000000" }  → Pool.deposit_idle_to_vault(admin, barrio_id, amount)
redeem  req { "barrioId": "<hex64>", "shares": "12345" }            → Pool.redeem_from_vault(admin, barrio_id, shares)
200 { "ok": true, "txHash": "…", "ledger": n }
422 CONTRACT_ERROR  // details.contract ∈ { pool, yield_adapter, blend_pool }; details.name ∈
                    //   pool: INSUFFICIENT_LIQUIDITY(#10) | ADAPTER_NOT_CONFIGURED(#9) | INVALID_AMOUNT(#7) | INVALID_BPS(#12)
                    //   yield_adapter: INVALID_AMOUNT(#4) | INSUFFICIENT_SHARES(#5) | UNAUTHORIZED(#3)
                    //   blend_pool: código crudo
404 BARRIO_NOT_FOUND · 503 RESTORE_REQUIRED
```

Montos como **string decimal** (i128, stroops con 7 decimales). Solo mueven fondos Pool ↔ adapter
(sin pérdida posible). Cupo (deposit + redeem juntos): 20/día por IP · 20/día global.

---

## Variables de entorno

Copia `.env.example` a `.env`. Obligatorias:

| Variable | Significado |
|---|---|
| `NETWORK` | Debe ser exactamente `testnet`. Cualquier otro valor → el proceso no arranca. |
| `RELAYER_ADMIN_SECRET` | Clave `S…` con la que firma el relayer: la maestra de la cuenta admin o un firmante autorizado de ella. La **cuenta** es siempre `deployments.admin` (`GBLS7PL5…`) y no depende de esta variable. Si la clave no puede firmar por esa cuenta, el proceso no arranca ([verificación on-chain](#verificación-del-firmante-al-arrancar)). Nunca al repo ni a logs. |

`RELAYER_APP_KEY` **ya no existe** (0.3.0). Si sigue definida —el secret de un despliegue anterior—
se ignora, sin validarla, y el arranque escribe un único `warn`:

```
RELAYER_APP_KEY ya no se usa: el relayer es público con cupos; puedes borrar el secret
```

`MINT_PER_IP_DAILY` **tampoco existe ya** (0.4.0): acotaba el endpoint que se retiró. Si sigue
definida se ignora y el arranque lo avisa con otro `warn`.

Opcionales (default entre paréntesis):

| Variable | Default | Significado |
|---|---|---|
| `RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC |
| `HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon (preflights de cuenta/trustline/balance) |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Escucha HTTP |
| `FAUCET_AMOUNT_STROOPS` | `200000000` | Monto del faucet (20 USDC, 7 decimales) |
| `RATE_FAUCET_PER_ADDRESS_MINUTES` | `10` | Ventana por address del faucet |
| `RATE_FAUCET_DAILY` | `50` | Cupo diario global del faucet |
| `RATE_REGISTER_DAILY` | `20` | Cupo diario de `register-merchant` |
| `RATE_MINT_DAILY` | `20` | Credenciales de residente que se emiten al día, en total (canjes de invitación aceptados) |
| `RATE_VAULT_DAILY` | `20` | Cupo diario conjunto de `vault/*` |
| `RATE_PER_IP_PER_MINUTE` | `60` | Limitador por IP y minuto, en memoria. Cubre también los 404. La clave es el seudónimo de [la IP del cliente](#la-ip-del-cliente) |
| `FAUCET_PER_IP_DAILY` | `10` | Cupo diario **por IP** del faucet (misma clave de IP que el limitador por minuto) |
| `REGISTER_PER_IP_DAILY` | `10` | Cupo diario por IP de `register-merchant` |
| `REDEEM_FAILURES_PER_IP_PER_HOUR` | `10` | Canjes de invitación **rechazados** que se le admiten a una IP en una hora. Los que salen bien no cuentan |
| `OPERATOR_KEYS` | `[]` | Llaves del operador: un arreglo JSON de `{ "id", "publicKey", "purpose": "invites", "status": "active" \| "retired" }`, hasta 32. Solo claves **públicas** (`G…`); con una secreta el proceso no arranca. Ver [Invitaciones](#invitaciones) |
| `VAULT_PER_IP_DAILY` | `20` | Cupo diario por IP conjunto de `vault/*` (deposit + redeem) |
| `VAULT_ENDPOINTS_ENABLED` | `true` | `false` → `/v1/vault/*` responde 404 |
| `LOG_LEVEL` | `info` | pino (`fatal…trace`, `silent`) |
| `DEPLOYMENTS_FILE` | `config/deployments.testnet.json` | Copia literal del `deployments.json` del monorepo |
| `QUEUE_CAP` | `20` | Jobs en espera antes de `503 QUEUE_FULL` |
| `JOB_DEADLINE_MS` | `70000` | Deadline del pipeline por job (simulate → poll) |
| `RPC_REQUEST_TIMEOUT_MS` | `15000` | Timeout de **cada** request HTTP al RPC/Horizon (un upstream colgado no bloquea la cola) |
| `JOB_TIMEOUT_MS` | `90000` | Timeout duro del job. Regla validada al arrancar: `JOB_TIMEOUT_MS >= JOB_DEADLINE_MS + RPC_REQUEST_TIMEOUT_MS + 5000` (el deadline puede vencer en mitad de una request al RPC que aún tarda hasta `RPC_REQUEST_TIMEOUT_MS`) |
| `SUBMIT_ATTEMPTS` | `5` | Reintentos de `sendTransaction` ante `TRY_AGAIN_LATER` / red |
| `SUBMIT_BACKOFF_MS` | `3000` | Espera entre reintentos |
| `TX_TIMEOUT_SECONDS` | `30` | `maxTime` de la transacción. Es también lo máximo que un sobre puede quedar «en vuelo»: pasado ese tiempo la red ya no lo aplica |
| `IDEMPOTENCY_TTL_MS` | `86400000` | Cuánto responde una tarea terminada por su `idempotency-key`, **contado desde que terminó** (24 h). Pasado ese plazo se borra del diario. Tiene que ser más largo que cualquier caída razonable del relayer: con 10 min, un reintento tras media hora sin servicio ejecutaría la operación dos veces |
| `HEALTH_CACHE_MS` | `10000` | Caché de `/v1/health` (la ida a RPC/Horizon se corta a los 8 s, fijo) |
| `DATABASE_PATH` | `./data/relayer.db` | Archivo de la [base de datos](#base-de-datos-sqlite). En la imagen de contenedor, `/data/relayer.db`. Debe estar en un sistema de archivos local |
| `MIGRATE_ON_START` | `false` | `true` → si faltan migraciones, el servidor las aplica al arrancar en vez de negarse. Para plataformas donde no se puede correr un paso previo con el volumen montado |
| `EVENT_INDEX_ENABLED` | `true` | `false` → este proceso no lee eventos de la red. `GET /v1/events` sigue sirviendo lo que ya está guardado. Si pasa apagado más de lo que conserva el RPC (unos 7 días), al encenderlo queda un [hueco](#huecos) |
| `EVENT_INDEX_POLL_MS` | `10000` | Cada cuánto se le pregunta al RPC por eventos nuevos, contado desde que termina la pasada anterior. Mínimo, 1000 |
| `EVENT_INDEX_START_LEDGER` | — | Desde qué ledger responde el [índice de eventos](#índice-de-eventos): por ejemplo, el del despliegue de los contratos. Solo vale para una fuente que todavía no existe en la base. Sin ella, una fuente nueva empieza en lo más antiguo que conserve el RPC. Ver [Desde dónde empieza](#desde-dónde-empieza) |
| `CLIENT_IP_SOURCE` | `socket` | De dónde sale [la IP del cliente](#la-ip-del-cliente): `socket` (la dirección de la conexión; las cabeceras se ignoran) o `header` (una cabecera que escribe tu proxy). **Detrás de un proxy hay que poner `header`**: con `socket` todos los clientes comparten cupo |
| `CLIENT_IP_HEADER` | — | Con `header`: la cabecera que escribe el proxy (en Fly, `fly-client-ip`). Obligatoria en ese modo |
| `TRUSTED_PROXY_CIDRS` | — | Con `header`: bloques CIDR, separados por comas, desde los que se acepta la cabecera (en Fly, `172.16.0.0/12`). Obligatoria en ese modo. Desde cualquier otra dirección la cabecera se ignora |

Consecuencia para el cliente (sesión B): el **timeout HTTP de la app debe ser ≥ 95 s**
(`JOB_DEADLINE_MS` 70 s + `RPC_REQUEST_TIMEOUT_MS` 15 s + margen), porque una respuesta válida
puede tardar hasta `JOB_TIMEOUT_MS`. Ver [`docs/SESION_B_APP.md`](docs/SESION_B_APP.md).

### Verificación del firmante al arrancar

Hasta la 0.1.0 el proceso exigía que `RELAYER_ADMIN_SECRET` derivara exactamente a
`deployments.admin`. Desde la 0.2.0 la clave puede ser un firmante de esa cuenta, así que la
comprobación pasa a hacerse **contra el ledger**, con el mismo espíritu (nunca correr con una clave
que no puede firmar por el admin): antes de escuchar, el proceso carga la cuenta admin de Horizon y
busca la clave pública del secret entre sus `signers`.

| Resultado | Cuándo | Qué hace el relayer |
|---|---|---|
| autorizado | la clave está en `signers` con peso ≥ umbral medio de la cuenta (y ≥ 1: con umbral 0 sigue haciendo falta una firma válida) | arranca; `signerAuthorized: true` |
| no autorizado | no está en `signers`, tiene peso 0 (p. ej. la maestra ya deshabilitada), su peso no llega al umbral, o la cuenta no existe en la red | **no arranca**: log `fatal` con la cuenta, el firmante y el motivo, y `exit 1` |
| sin verificar | Horizon no responde tras 3 intentos (esperas de 1 s y 2 s) | arranca igualmente con un `warn` —un parpadeo de Horizon no debe dejar la máquina en crash-loop— y queda *sin verificar* hasta la primera lectura correcta de `/v1/health`, que repite la comprobación |

`payment` e `invoke_host_function` —lo único que envía el relayer— son operaciones de umbral
**medio**; el alto (el de `set_options`) no cuenta. Si la cuenta tuviera el umbral bajo por encima
del medio también se exige ese, porque la red valida la transacción contra el bajo. Si aun así la
red rechaza una firma (`txBadAuth` / `opBadAuth`), el POST responde `502 UNAUTHORIZED_ADMIN`, no
reintentable.

---

## Base de datos (SQLite)

> **Estado en `main`:** la base se crea, se migra, se respalda y se restaura, y el servidor la exige
> al arrancar. Guarda los **cupos** (`quota_windows`), las sales del seudónimo de IP
> (`daily_salts`), el **diario de tareas**, con la idempotencia (`jobs` y `job_attempts`), y, desde
> la migración 0002, las **invitaciones** (`invites`), las llaves públicas del operador y los nonces
> de sus peticiones (`operator_keys`, `operator_nonces`) y la **auditoría** (`audit_events`). Desde
> la migración 0003, también el **índice de eventos** (`event_sources`, `events`, `event_gaps`).

El relayer guarda su estado en un archivo de SQLite, con el módulo `node:sqlite` que trae Node 24:
no hay addon nativo ni binario que se descargue al instalar. Ese módulo está en "release
candidate" en Node 24, no estable; por eso la versión de Node va fijada y todo el acceso pasa por un
solo archivo, `src/db/open.ts`.

- **Durabilidad:** modo WAL con `synchronous=FULL` (fsync en cada commit). Lo confirmado sobrevive a
  la muerte del proceso y a un corte de luz.
- **Un sistema de archivos local.** WAL no funciona sobre NFS ni sobre carpetas compartidas; el
  relayer lo comprueba al abrir y no arranca si SQLite no pudo activarlo.
- **El archivo es del relayer.** Lleva una marca propia (`application_id`), y un archivo que no la
  tenga —otra base de SQLite, o algo que no es una base— se rechaza sin tocarlo.
- **Permisos:** la base, sus respaldos y la carpeta que el relayer crea quedan solo para el usuario
  que lo corre (0600 y 0700).

### Migraciones

El esquema cambia solo con migraciones numeradas (`src/db/migrations/`), hacia adelante. Cada una
corre en su propia transacción y deja su SHA-256 en la tabla `schema_migrations`.

**El servidor no migra por su cuenta.** Al arrancar compara versión y checksums:

| La base está… | Qué hace el servidor |
|---|---|
| al día | arranca |
| vacía o atrasada | sale con código 1 y dice que hay que correr `raiz-relayer migrate` (con `MIGRATE_ON_START=true`, migra y arranca) |
| más nueva que el código | sale con código 1: hay que arrancar la versión que la migró o restaurar un respaldo. No hay vuelta atrás automática |
| con una migración que no coincide con la del código | sale con código 1 y no la toca |

Antes de migrar una base que ya tenía un esquema anterior se guarda una instantánea al lado,
`<base>.pre-migrate-v<versión>-<fecha>`, con su `.sha256`. Si esa instantánea no se puede escribir,
no se migra. Las instantáneas no se borran solas.

### Comandos

```bash
npm run cli -- migrate                 # en desarrollo (tsx)
node dist/cli.js migrate               # compilado, y dentro de la imagen
node dist/cli.js backup /ruta/relayer-2026-12-11.snapshot
node dist/cli.js restore /ruta/relayer-2026-12-11.snapshot
node dist/cli.js jobs list --state needs_review
node dist/cli.js jobs settle 41 --applied --ledger 4365500
node dist/cli.js audit verify --checkpoint 42:<hash>
node dist/cli.js audit tail --limit 50
```

Estos leen `DATABASE_PATH` (o `--db <ruta>`) y nada más: no necesitan `RELAYER_ADMIN_SECRET` y
ninguno toca la red. Salen con 0 si todo fue bien, con 1 si el comando falló (una línea
`Error [CÓDIGO]: …`) y con 2 si el uso es incorrecto. Una opción que no va con el comando es uso
incorrecto: no se acepta en silencio.

Los de `invites` (`keygen`, `issue`, `list`, `revoke`) son de otra clase: corren en la máquina del
operador, hablan con un relayer por HTTP y no abren ninguna base. Están en
[Invitaciones](#invitaciones).

- **`backup <archivo>`** escribe una instantánea consistente en un solo archivo y, al lado,
  `<archivo>.sha256` (formato de `sha256sum`, se comprueba con `sha256sum -c`). Se puede correr
  **con el relayer encendido**: trae lo confirmado hasta ese momento. Nunca sobrescribe.
- **`restore <archivo>`** exige el `.sha256`. Sobre una copia de la instantánea comprueba el
  checksum, la integridad de SQLite y que el archivo es del relayer; si es de una versión anterior
  del esquema, la migra. Solo entonces sustituye la base, y **se niega si otra conexión la tiene
  abierta**: hay que detener el relayer antes. Si la base que había tenía datos, queda guardada en
  `<base>.pre-restore-<fecha>`. Si algo falla, la base queda como estaba.

- **`jobs list`** muestra las tareas del [diario](#diario-de-tareas), las más recientes primero
  (`--state <estado>`, `--limit <n>` —50 por defecto—, `--json`). De cada una, su estado, el código
  de su error y sus sobres, con el hash y el número de secuencia. **No muestra** la entrada de la
  operación, su `idempotency-key` ni el sobre firmado. Abre la base en solo lectura.
- **`jobs settle <id>`** cierra a mano una tarea en revisión, después de comprobar su hash en un
  explorador ([runbook](#runbook-una-tarea-en-revisión)): `--applied --ledger <n>` o
  `--not-applied`. Solo actúa sobre tareas en `needs_review`. Se puede correr con el relayer
  encendido. Si la tarea es el canje de una invitación, la invitación se cierra con ella, y la
  decisión queda en la auditoría (`job.settled`); todo en una transacción.
- **`audit verify`** recorre la cadena de [auditoría](#auditoría) y sale con 1 en la primera fila
  alterada o que falte. Con `--checkpoint <n>:<hash>` la compara además con un punto de control
  guardado fuera (el `audit.count` y el `audit.head` que publicó `/v1/health` en algún momento):
  es lo que detecta una cadena recortada por el final o reescrita entera. Al terminar muestra el
  punto de control de ese momento. Solo lectura.
- **`audit tail`** muestra los últimos eventos (`--limit <n>` —20 por defecto—, `--json`). Solo
  lectura.

`jobs` y `audit` nunca crean ni migran una base: con una ruta mal escrita o un esquema atrasado,
fallan y lo dicen.

El checksum importa: SQLite no guarda uno por página, así que un byte cambiado dentro de un dato
pasa su comprobación de integridad. Solo el SHA-256 lo detecta, y hay un test que lo demuestra.

Es una herramienta local, no un servicio de respaldo: dónde se guardan las instantáneas, cada
cuánto y cuántas se conservan lo decide quien opera el relayer.

---

## Diario de tareas

Cada operación que pasa la validación y los preflights se escribe en la base **antes** de firmar
nada, y cada sobre firmado, **antes** de enviarse. Con eso el relayer puede contestar, también
después de que lo maten, a la única pregunta que importa: ¿esta operación se aplicó en la cadena?

- **`jobs`**: una fila por operación aceptada, creada en la misma transacción que consume sus
  cupos. Guarda el tipo de operación, su `idempotency-key` (si vino), el hash del body, el resultado
  o el error, y hasta cuándo responde por su key.
- **`job_attempts`**: una fila por sobre firmado, con su hash, el sobre, su número de secuencia, su
  `maxTime` y lo que pasó con él. **En toda la base solo puede haber un sobre sin resultado** (lo
  impide un índice único): la cuenta admin tiene un solo número de secuencia, y firmar otro sobre
  sin saber qué pasó con el anterior es justo el doble gasto que esto evita.

| Estado de la tarea | Significa | Su `idempotency-key` |
|---|---|---|
| `accepted` | registrada y con sus cupos consumidos; todavía no se firmó nada | ocupada |
| `in_flight` | se firmó un sobre y la tarea no ha terminado | ocupada |
| `succeeded` | el sobre se aplicó; guarda su `txHash` y su `ledger` | responde lo mismo 24 h desde que terminó |
| `failed` | terminó sin aplicarse, o se aplicó con fallo | libre |
| `aborted` | el proceso murió antes de firmar nada (`RELAYER_RESTARTED`) | libre |
| `needs_review` | no se pudo saber si se aplicó | ocupada hasta que una persona la cierre |

Un sobre pasa de `pending` a `success`, `failed`, `expired`, `rejected` (la red no lo aceptó al
recibirlo) o `unknown`. Las tareas terminadas se borran del diario cuando vence su plazo, con sus
sobres; las abiertas y las que esperan revisión no se borran nunca.

### Cómo se decide qué pasó con un sobre

El relayer le pregunta a la red por el hash (`getTransaction`). «No se aplicó» solo se anota **con
prueba**:

1. La red dice que se aplicó, bien o con fallo: es definitivo.
2. No lo conoce y el último ledger cerró **antes** del `maxTime` del sobre: todavía puede aplicarse.
   Se reenvía **el mismo sobre** —la red lo aplica como mucho una vez— y se sigue preguntando.
3. No lo conoce, el último ledger cerró **después** de `maxTime` y la historia que conserva ese RPC
   cubre toda la vida del sobre, con una hora de margen: caducó sin aplicarse (`TX_EXPIRED`).
4. No lo conoce pero su historia no llega tan atrás (el relayer estuvo caído más que la retención
   del RPC —7 días en el RPC público de testnet, según [la sonda](#tests)—, o el RPC acaba de
   arrancar): se lee la secuencia de la cuenta, en un ledger igual o posterior al que probó el
   vencimiento. Si es menor que la del sobre, esa secuencia nunca se gastó: caducó. Si no, se le
   pregunta a Horizon por el hash.
5. Si Horizon tampoco lo conoce, no hay forma de saberlo: la tarea queda en `needs_review`
   (`TX_OUTCOME_UNKNOWN`). No se reintenta sola; la cierra una persona
   ([runbook](#runbook-una-tarea-en-revisión)).

La hora del último ledger sale de la propia respuesta de `getTransaction` o, si falta, de
`getHealth`. Nunca de `getLatestLedger`: ahí el SDK decodifica el ledger, y un protocolo nuevo lo
rompe ([incidente](docs/evidencia/incidente_health_protocolo30.md)). El envío tampoco lo usa ya.

Esto corre en cuatro momentos: **al arrancar**; **a la cabeza de cada operación**, antes de pedir
la secuencia (una sola consulta: si el sobre anterior sigue sin resultado, esa operación responde
`TX_TIMEOUT` con `txHash: null` y no firma nada); **cuando llega un reintento** con la key de la
tarea; y **cada 15 s** mientras haya un sobre pendiente, aunque no llegue nadie.

### Después de una caída

Al arrancar, antes de atender a nadie, el relayer cierra lo que el proceso anterior dejó a medias:

- Tareas que no llegaron a firmar nada → `aborted`, con la key libre. No pasó nada en la cadena.
- La tarea con un sobre sin resultado → se queda como está, y se le pregunta a la red en el primer
  turno de la cola: cualquier petición que llegue espera detrás y no firma nada hasta que se sepa.
  Si el RPC no contesta, el relayer arranca igual y sigue preguntando.

Si había algo abierto lo dice en **una** línea `warn` del log, `diario de tareas: el proceso
anterior dejó tareas abiertas`, con cuántas abortó (`aborted`), el hash del sobre pendiente
(`pendingTxHash`) y cuántas esperan revisión (`needsReview`). El sobre no va al log.

### Lo que esto no hace

- **No devuelve cupos.** Los de una tarea que terminó `failed` o `aborted` quedan consumidos:
  una petición cortada por un reinicio gasta cupo otra vez al reintentarse.
- **No sirve de historial.** Una tarea terminada se borra a las 24 h de terminar.
- **No adivina.** Cuando ni el RPC ni Horizon pueden decir qué pasó, hace falta una persona.
- **`jobs settle` confía en quien lo ejecuta.** Deja un evento en la [auditoría](#auditoría)
  (`job.settled`, con la tarea, el hash y lo que se decidió), pero el evento no dice qué persona
  fue: lo escribe quien tenga acceso a la máquina y al archivo de la base.
- **La regla 3 supone que el reloj de la máquina no va más de una hora por delante del de la red**
  en el momento de firmar: compara la historia del RPC (reloj de la red) con el momento en que se
  firmó el sobre (reloj de la máquina). Con un reloj más adelantado que eso **y** el relayer caído
  casi tanto como la retención del RPC, podría dar por caducado un sobre que sí se aplicó. Mantén la
  hora de la máquina sincronizada (NTP).
- **La base no recuerda de qué red ni de qué cuenta es.** No reutilices un archivo de base en un
  despliegue con otra cuenta admin u otra red.
- **Protege de la muerte del proceso, no de perder el disco.** Lo confirmado sobrevive a un
  `SIGKILL` (hay un test que mata el proceso de verdad); si se pierde el volumen, se pierde el
  diario, y con él la memoria de qué se firmó.

---

## Invitaciones

Desde la 0.4.0 la credencial de residente se emite solo a quien trae un **código de invitación**.
Los códigos los emite el **operador** —quien lleva el padrón de un territorio— desde su propia
máquina y con una llave que el relayer no tiene: el relayer guarda la clave pública y verifica
firmas.

De un código, el relayer guarda su hash y nada más. El código en claro existe en dos sitios: la
pantalla del operador en el momento de emitirlo, una sola vez, y el papel o el mensaje con el que
llega a la persona.

### El código

Formato `raiz-invite-v1`: 20 símbolos del alfabeto Crockford base32
(`0123456789ABCDEFGHJKMNPQRSTVWXYZ`: sin `I`, `L`, `O` ni `U`, que se confunden al leer o al
dictar), en cuatro grupos de cinco. Por ejemplo, `04HMA-SW9NF-6YY09-38NKM`.

- Diecinueve símbolos son azar de un generador criptográfico (95 bits). Adivinar uno no es viable,
  y por eso el hash no necesita un secreto más en el servidor.
- El último es un símbolo de control (Luhn mod 32). No protege de nadie: detecta el error de
  tecleo antes de gastar un intento.
- Antes de validar se normaliza lo tecleado: mayúsculas, sin guiones ni espacios, `I` y `L` pasan
  a `1`, `O` pasa a `0`.
- Lo que se guarda y se busca es `SHA-256("raiz-invite-v1\0" || código normalizado)`.

Vectores de referencia, los mismos para el relayer y para la app:
[`docs/vectors/raiz-invite-v1.json`](docs/vectors/raiz-invite-v1.json).

### Puesta en marcha (una vez)

El CLI corre en la máquina del operador, desde un clon de este repo (`npm ci && npm run build`).

```bash
# 1. Crear la llave. La clave secreta va a un archivo nuevo y no pasa por la pantalla;
#    lo que se muestra es la entrada PÚBLICA para el relayer.
node dist/cli.js invites keygen --out ~/raiz-operador.secret
#   {"id":"op-2026-12","publicKey":"G…","purpose":"invites","status":"active"}

# 2. En el relayer: poner esa entrada en la variable OPERATOR_KEYS, dentro de un arreglo JSON,
#    y reiniciarlo. Con Docker, entre comillas simples para que el shell no toque el JSON:
docker run … -e OPERATOR_KEYS='[{"id":"op-2026-12","publicKey":"G…","purpose":"invites","status":"active"}]' raiz-relayer

# 3. Comprobar que el relayer la ve, y anotar su audiencia.
curl -s https://<relayer>/v1/health | jq .invites
#   { "enabled": true, "audience": "testnet:GBLS7PL5…", … }

# 4. Decirle al CLI con quién habla y quién firma.
export RAIZ_RELAYER_URL=https://<relayer>
export RAIZ_OPERATOR_KEY_ID=op-2026-12
export RAIZ_OPERATOR_AUDIENCE=testnet:GBLS7PL5…        # red y cuenta admin del despliegue
export RAIZ_OPERATOR_SECRET_FILE=~/raiz-operador.secret
```

En PowerShell las variables se ponen con `$env:RAIZ_RELAYER_URL = "https://<relayer>"`, y así las
demás. Cada una tiene su opción equivalente (`--url`, `--key-id`, `--audience`, `--secret-file`).

`OPERATOR_KEYS` no es un secreto: lleva claves públicas. En una plataforma con archivo de
configuración puede ir ahí, a la vista y con historial; en `fly.toml`, por ejemplo, dentro de
`[env]` y entre comillas simples (`OPERATOR_KEYS = '[{"id":…}]'`), que en TOML dejan el JSON tal
cual. Si prefieres pasarla en la línea de órdenes, cuidado con el shell: PowerShell 5 quita las
comillas dobles de un argumento antes de dárselo al programa, y el JSON llega roto (el relayer no
arranca y dice que `OPERATOR_KEYS` no es JSON válido).

- **La clave secreta no se escribe en la orden.** Se lee de un archivo o, si no hay archivo, de
  `RAIZ_OPERATOR_SECRET`. No hay opción para pasarla: quedaría en el historial del shell y en la
  lista de procesos. El CLI no la muestra nunca, tampoco en los errores. `keygen` no sobrescribe un
  archivo que ya existe. Guarda una copia de respaldo fuera de esa máquina: si se pierde, no se
  recupera (se crea otra llave y se retira esta).
- **La audiencia la escribes tú.** Es `<red>:<cuenta admin>` del despliegue que esperas
  (`deployments.admin`), y `/v1/health` sirve para compararla, no para copiarla a ciegas de una URL
  que no conoces: el CLI firma para la audiencia que le digas, y un relayer con otra audiencia
  rechaza la petición.
- **Solo HTTPS**, salvo contra esta misma máquina (`http://localhost…`). El CLI no sigue
  redirecciones.
- `OPERATOR_KEYS` lleva claves **públicas**. Si alguien pega ahí una clave secreta (`S…`), el
  relayer no arranca y el error no la repite.

### Emitir, consultar y revocar

```bash
# 25 códigos para un barrio, válidos una semana. Salen por la salida estándar, uno por línea.
node dist/cli.js invites issue --territory <hex64 del barrio> --count 25 --expires-in 7d > codigos.txt

node dist/cli.js invites list --batch <id del lote>      # metadatos; nunca códigos
node dist/cli.js invites revoke --batch <id del lote>    # o --ids 12,13 · --issuer <id de llave> · --all
```

- **`issue`** genera los códigos en esa máquina, sube sus hashes y, cuando el relayer confirma el
  lote, los escribe. El resumen (id del lote, cuántos, cuándo vencen) va por la salida de error,
  así que el archivo queda solo con códigos; con `--json` sale todo en un documento. **No se pueden
  volver a mostrar**: el relayer no los tiene. Hasta 500 por lote; vencen entre 5 minutos y 90 días
  (`30m`, `12h`, `7d`…).
- **Si la respuesta se pierde**, `issue` repite la misma emisión —hasta tres intentos—, que el
  relayer reconoce y no duplica. Si aun así no llega a confirmarse, no muestra ningún código y lo
  dice: el lote puede haber quedado emitido, pero nadie conoce sus códigos y nadie puede
  canjearlos. Se localiza con `invites list --status issued` y se revoca.
- **`list`** filtra por `--batch`, `--issuer` y `--status` (`issued`, `reserved`, `redeemed`,
  `revoked`) y pagina con `--limit` (100) y `--after`. De cada invitación dice su estado, su lote,
  cuándo vence y, si se canjeó, la dirección y la transacción.
- **`revoke`** pide un solo selector. Una invitación con un canje en curso no se puede cortar —el
  sobre puede estar ya en la red—: queda revocada si ese canje no llega a aplicarse.
- Ante un `401`, el CLI compara lo que sí es público —la audiencia que anuncia el relayer y su
  reloj— y dice qué revisar. La firma solo vale con menos de 120 segundos de desfase.

| Estado | Significa |
|---|---|
| `issued` (libre) | Emitida. Se canjea si no venció y la llave que la emitió sigue activa. "Vencida" no es un estado: lo decide la fecha |
| `reserved` (en canje) | Un canje la tomó para una dirección y su tarea está en el [diario](#diario-de-tareas). La reserva y la tarea se escriben en la misma transacción |
| `redeemed` (canjeada) | La credencial se emitió. Guarda la dirección y la transacción |
| `revoked` (revocada) | La revocó el operador |

Una invitación reservada la cierra su tarea, en la misma transacción en que la tarea termina: si
el sobre se aplicó, queda canjeada; si falló de forma definitiva, vuelve a quedar libre; y si no se
pudo saber, sigue reservada hasta que quien opera [cierre la tarea](#runbook-una-tarea-en-revisión).
Las invitaciones no se borran nunca.

### Si la llave del operador se compromete

1. Crea una llave nueva (`invites keygen`) y cambia `OPERATOR_KEYS`: añade la nueva y deja la vieja
   con `"status": "retired"` (o quítala). Reinicia el relayer.
   Desde ese momento la llave vieja no firma nada y **sus códigos pendientes ya no se canjean**
   (`410 INVITE_ISSUER_RETIRED`).
2. Con la llave nueva, revoca lo que dejó la vieja: `invites revoke --issuer <id de la vieja>`.
3. Revisa qué se hizo con ella: `invites list --issuer <id de la vieja>` y `audit tail`.

Una llave retirada no vuelve: si `OPERATOR_KEYS` la trae otra vez como activa, o con otra clave
pública bajo el mismo id, el relayer se niega a arrancar. Lo que ya se canjeó con sus códigos no
se deshace: el contrato v1 no tiene forma de retirar una credencial.

### Auditoría

La tabla `audit_events` solo admite inserciones —tres triggers abortan cualquier `UPDATE`, `DELETE`
o reemplazo de una fila— y cada fila encadena la anterior:
`hash = SHA-256(hash anterior || JSON canónico de la fila)`.

| Se registra | Con qué |
|---|---|
| Alta y retiro de una llave del operador | el id de la llave; en el alta, su clave pública |
| Emisión de un lote | la llave que firmó, el lote, cuántos códigos, el territorio y el vencimiento |
| Revocación | la llave que firmó, el selector y qué invitaciones cambió |
| Reserva, canje y liberación de una invitación | la invitación y su tarea; en el canje, la dirección y la transacción |
| Rechazo de un código que existe (revocado, vencido, ya canjeado…) | la invitación y el motivo; **no** la dirección que lo intentó |
| Petición de operador rechazada | solo si nombra una llave que consta, y hasta 20 por llave y hora |
| Cierre manual de una tarea (`jobs settle`) | la tarea, su hash y lo que se decidió |

Los intentos con códigos mal formados o que nadie emitió **no** dejan evento: solo se cuentan
(`invites.rejected` en `/v1/health`), para que desde fuera no se pueda inflar la tabla. El sujeto
de un evento es el id de una invitación, de un lote, de una llave o de una tarea; nunca un código
ni su hash.

```bash
node dist/cli.js audit verify                          # recorre la cadena
node dist/cli.js audit verify --checkpoint 42:<hash>   # y la compara con un punto de control
node dist/cli.js audit tail --limit 50
```

**Qué prueba la cadena y qué no.** Quien altera una fila, o quita una de en medio, rompe la cadena
de ahí en adelante y `audit verify` lo dice. Pero quien puede escribir en el archivo de la base
puede quitar los triggers y recalcular todos los hashes, o recortar las últimas filas: eso solo se
nota comparando con un punto de control guardado **fuera** de la base. Para eso `/v1/health`
publica `audit.count` y `audit.head`. Guárdalos de vez en cuando en otro sitio.

### Lo que esto no hace

- **No prueba identidad ni residencia.** Prueba que quien canjea tenía un código que emitió el
  operador. Lo demás —a quién se le da cada código— ocurre fuera del relayer.
- **El código es al portador.** Quien lo tenga lo canjea para la dirección que quiera: un código
  fotografiado o reenviado vale igual. No hay prueba de control de la dirección.
- **Una credencial emitida no se retira.** Revocar actúa sobre códigos sin canjear. Una dirección
  solo puede ser residente una vez y de un solo territorio; eso lo impone el contrato.
- **No limita al operador.** Quien tiene la clave secreta de una llave activa emite los códigos que
  quiera. La auditoría lo deja escrito; no lo impide. El techo es `RATE_MINT_DAILY`, las
  credenciales que el relayer emite en un día.
- **Una jornada de inscripción necesita subir el cupo.** Con los valores por defecto se emiten 20
  credenciales al día: sube `RATE_MINT_DAILY` antes. Los canjes que salen bien no gastan el cupo de
  rechazos por IP, así que muchas personas detrás de la misma red no se bloquean entre sí. Diez
  canjes rechazados en una hora desde esa red —códigos vencidos, revocados o ya usados; un error de
  tecleo no cuenta— sí la dejan sin poder canjear hasta que pase la hora
  ([Límites y cupos](#límites-y-cupos)).

---

## Índice de eventos

El RPC público conserva unos siete días de eventos. Para que los pagos y las ejecuciones de
propuestas se puedan seguir consultando después, el relayer los copia a su base a medida que
ocurren y los sirve en [`GET /v1/events`](#get-v1events-público-sin-red).

- **Fuentes.** Qué contrato emite qué sale del archivo de despliegue, no de la configuración: el
  Pool, `payment`; el Treasury, `execution`. Cada fuente lleva la versión del formato de su evento
  (hoy, 1) y avanza por su cuenta, con su cursor.
- **Lectura.** Cada `EVENT_INDEX_POLL_MS` (10 s) el relayer le pide al RPC, con `getEvents`, lo que
  hay después del cursor de cada fuente, página a página, hasta alcanzar la punta de la cadena. Solo
  lee: no firma nada ni pasa por la cola de transacciones, y empieza cuando el relayer ya está
  atendiendo, así que un RPC lento o caído no retrasa ni detiene nada más.
- **Una sola vez.** Los eventos de una página, los huecos que se detectaron al pedirla y el cursor
  nuevo se confirman en **una misma transacción** de la base. Si el proceso muere antes, de esa
  página no queda nada y se vuelve a pedir con el cursor anterior; si muere después, está entera y
  el cursor apunta a la siguiente. No hay un estado intermedio en el que un evento se pierda o quede
  dos veces, y además el `id` del evento es la llave primaria. Si dos procesos comparten la base, el
  segundo ve que el cursor ya no es el que usó, descarta su página y vuelve a leer.
- **Sin adivinar.** Un evento se guarda solo si tiene exactamente la forma que su contrato y su
  versión dicen. El que no la tiene no se guarda a medias: su ledger queda anotado como hueco.

### Qué guarda

| Tabla | Qué tiene | Cuánto dura |
|---|---|---|
| `event_sources` | una fila por contrato y tipo de evento: desde qué ledger responde, hasta cuál lleva leído y su cursor | siempre |
| `events` | de cada evento: su `id`, el ledger y su hora de cierre, el hash de la transacción, el territorio y los datos decodificados | siempre: no se purgan |
| `event_gaps` | los tramos de ledgers en los que puede faltar algo, con su motivo y cuándo se detectaron | siempre: no se borran |

De un pago se guardan el comercio, el monto, la propina y el territorio. **La dirección de quien
pagó no se guarda**: el decodificador comprueba que el dato está y no lo devuelve, así que no llega
a la base, a un respaldo ni a un log; tampoco se guarda el XDR original del evento. La transacción
sigue siendo pública en la cadena, y su hash está aquí. Lo que el relayer no hace es mantener,
pasados los siete días del RPC, una lista propia de quién pagó a quién. Un test indexa un pago real
de testnet y busca los bytes de esa dirección en el archivo de la base, en su WAL y en el log.

### Desde dónde empieza

La primera vez que el relayer ve una fuente decide desde qué ledger responde por ella y lo deja
escrito (`sources[].startLedger`). Se decide una sola vez:

- **Sin configurar nada**, empieza en lo más antiguo que conserve el RPC en ese momento, con un
  margen de 120 ledgers (unos diez minutos): en la práctica, una semana atrás. De antes no tiene
  nada, y no dice tenerlo.
- **Con `EVENT_INDEX_START_LEDGER`**, empieza en ese ledger: sirve para que el índice responda desde
  el despliegue de los contratos. Si el RPC ya no conserva ese ledger, se lee desde lo más antiguo
  que haya y el tramo que no se pudo leer queda como [hueco](#huecos): el índice dice desde dónde
  debería tener datos y qué parte le falta. Si ese ledger todavía no existe, la fuente espera a que
  la cadena llegue.

La variable no cambia una fuente que ya existe: si su punto de partida es otro, el relayer lo avisa
con un `warn` y sigue valiendo el que tiene. Con una base nueva y los contratos v1 de hoy,
desplegados hace meses, esto significa que **los eventos anteriores a la última semana no entran**:
el RPC público ya no los tiene, y el relayer no los busca en otra parte.

### Huecos

Un hueco es un tramo de ledgers de una fuente en el que el índice puede no tenerlo todo. Se anota en
la misma transacción que la página que lo descubre, y `GET /v1/events` lo reporta con
`complete: false`.

| `reason` | Cuándo | Qué tramo |
|---|---|---|
| `retention` | Lo que tocaba leer ya no lo conserva el RPC: el punto de partida configurado es más antiguo, o el relayer estuvo parado —o con el índice apagado, o sin poder llegar al RPC— más de lo que el RPC conserva (unos 7 días) | Desde el primer ledger sin leer hasta el anterior a aquel desde el que se reanudó |
| `undecodable` | Un evento de la fuente no tiene la forma que esta versión espera | El ledger de ese evento |

Para saber si algo ya no se conserva no se interpreta el mensaje de error del RPC: se le pregunta a
`getHealth` qué rango de ledgers tiene, y se compara. Después de un hueco por retención la lectura
se reanuda 120 ledgers más allá del más antiguo disponible —ese borde se mueve mientras se
pregunta—, y esos 120 ledgers forman parte del hueco.

Un evento que no se puede decodificar no detiene la lectura: se avisa en el log (el `id` del evento,
su ledger y qué no cuadró; nunca su contenido), se anota el ledger y se sigue. Los demás eventos de
ese ledger sí se guardan.

**Los huecos no se borran ni se rellenan.** El RPC público ya no tiene esos eventos, y no hay un
comando para traerlos de otra parte ni para dar un hueco por cerrado.

### Cuando una fuente se detiene

Hay cosas que el índice no acepta, porque seguir sería adivinar. Detienen a **esa** fuente —la otra
sigue— y de la página no se escribe nada:

| `code` en el log | Qué pasó |
|---|---|
| `EVENT_CONFLICT` | El RPC devolvió un evento con un `id` que ya está guardado, y con otro contenido |
| `CURSOR_REGRESSED` | El cursor que devolvió queda por detrás de lo que ya estaba leído |
| `CURSOR_FORMAT` | Un cursor, el que devolvió el RPC o el guardado, no tiene la forma esperada |
| `EVENT_MALFORMED` | Un evento llegó sin su `id`, su ledger, su hora o su transacción, o no cuadran entre sí |
| `RANGE_UNKNOWN` | `getHealth` no dijo qué rango de ledgers conserva el RPC |

El relayer lo vuelve a intentar en cada pasada —si la causa era pasajera, sigue solo— y lo escribe
en el log con nivel `error`: `índice de eventos: la fuente no avanza hasta que alguien lo revise`.
La línea sale al primer fallo y después cada vez que la racha se duplica (2, 4, 8…), para no
repetirla cada 10 s. Un fallo de red es un `warn` con esa misma cadencia: `no se pudo leer; se
reintenta en la próxima pasada`.

**Cómo se ve desde fuera:** `events.throughLedger` de
[`/v1/health`](#get-v1health-público-cache-10-s) deja de subir. Con el índice sano sube cada pocos
segundos. Si se quedó quieto: mirar el log y correr [`npm run sonda`](#tests), que ejecuta el
indexador contra la red sin tocar la base. Si el RPC cambió de formato, toca actualizar el relayer.

### Lo que esto no hace

- **No trae historia.** Empieza donde el RPC todavía conserva datos. Lo anterior al `startLedger`
  de una fuente no está, y un hueco no se rellena.
- **Confía en el RPC.** Da por leído un ledger que el RPC dice haber recorrido: si el RPC omitiera
  un evento, el índice no lo sabría. Lo que sí detecta está en la tabla de arriba. Para comprobar un
  dato, cada evento lleva el `txHash` con el que buscarlo en la cadena.
- **Solo dos tipos de evento, y de los contratos v1:** `payment` y `execution`. Lo demás que emiten
  los contratos no se indexa. Los eventos de los contratos v2 entran con la 0.5.0.
- **Un despliegue a la vez.** Las fuentes son las del archivo de despliegue. Si cambia, las
  anteriores quedan con `active: false`: lo guardado se sigue sirviendo, y lo que esos contratos
  emitan después ya no se lee.
- **No es una métrica.** Sirve eventos, no totales. Quien sume tiene que mirar `complete`, `gaps` y
  el `startLedger` de cada fuente.
- **Necesita un RPC que entienda el comodín `**`** en el filtro de temas de `getEvents`. El de
  testnet (30.0.1) lo entiende, y la sonda lo comprueba en cada corrida con eventos reales.
- **Sin CORS** en la 0.4.0.

---

## Setup local

Requisitos: Node **24** (la versión exacta está en `.nvmrc`), npm, [Stellar CLI](https://developers.stellar.org/docs/tools/cli)
con la identidad `raiz-admin-signer`: la clave del firmante vigente de la cuenta admin. La cuenta
sigue siendo la de `deployments.admin` (`GBLS7PL5…`); la identidad `raiz-admin` del monorepo es su
clave **maestra**, que desde la rotación tiene peso 0 y ya no sirve para firmar.

```bash
git clone https://github.com/JuanWimmin/raiz-relayer && cd raiz-relayer
npm ci
cp .env.example .env
# El secret, desde la CLI (no lo pegues a mano en .env):
export RELAYER_ADMIN_SECRET=$(stellar keys show raiz-admin-signer)
npm run cli -- migrate     # crea ./data/relayer.db; sin esto el servidor no arranca
npm run dev                # tsx watch src/index.ts
curl -s http://localhost:8080/v1/health | jq .      # signerAuthorized: true
```

Prueba de humo de todos los endpoints contra un relayer vivo (no necesita ninguna credencial):

```bash
./scripts/smoke.sh                                            # local
RELAYER_URL=https://raiz-relayer.fly.dev ./scripts/smoke.sh   # desplegado
```

Con los valores de ejemplo no se firma nada, pero cada pasada gasta algo de cupo, el de tu IP y el
global: 1 de registro y 2 de vault (se rechazan al simular; ver
[Límites y cupos](#límites-y-cupos)), y uno de los diez canjes rechazados por hora de tu IP. No
emite ni canjea invitaciones de verdad: para eso hace falta una llave de operador.

## Tests

```bash
npm run typecheck   # tsc sobre src/ y test/
npm test            # vitest: cupos (memoria y SQLite), seudónimo y origen de la IP, logs, cola, idempotencia, diario de tareas (matriz de caídas y SIGKILL real), invitaciones, índice de eventos (RPC falso y SIGKILL real), firma del operador, auditoría, encode ScVal, errores, firmante (Horizon falso), submit (RPC falso), rutas (fastify.inject), base de datos y CLI
npm run test:ci     # lo mismo con cobertura (umbral del 90 % en src/db, src/journal, src/invites, src/operator, src/audit y src/events) y reporte JUnit en reports/junit.xml; es lo que corre CI
```

Los tests que respaldan una afirmación del modelo de amenazas llevan su identificador en el nombre,
por ejemplo `[TM-DUR-04]`. Los de la base de datos trabajan sobre archivos reales en una carpeta
temporal, con los mismos ajustes que producción; algunos lanzan un segundo proceso de Node para
comprobar el comportamiento entre procesos (base en uso, `SIGKILL`) y cinco arrancan el servidor de
verdad. Ninguno usa la red.

Los del diario de tareas (`test/journal/`) usan una red de mentira que se comporta como la de
verdad en lo que importa: aplica cada sobre como mucho una vez, exige la secuencia siguiente y
respeta `maxTime`; y apunta lo que el relayer nunca debe hacer: mandar un sobre mientras otro
todavía puede aplicarse. Sobre ella corre la **matriz de caídas**: el
proceso muere en cinco puntos (después de aceptar la tarea, después de escribir el sobre, después
de enviarlo, cuando la red ya cerró el ledger, y al anotar el resultado) con cuatro comportamientos
de la red (aplica, falla, nunca responde, deja caducar el sobre). En las veinte combinaciones se
comprueba que todo sobre que llegó a la red estaba antes en el diario, que no hay más de una
aplicación por tarea y que lo que el relayer responde es lo que pasó. Cinco tests más lanzan el
relayer en **otro proceso** y lo matan con `SIGKILL` de verdad; dos de ellos, en mitad del canje
de una invitación.

Los de invitaciones (`test/invites/`, `test/operator/`, `test/cli/`) corren el canje con el
servicio de verdad sobre esa misma red de mentira, que además recuerda quién es ya residente:
canjes simultáneos del mismo código, reinicios en cada punto del canje, y una búsqueda del código
en claro en la base, su WAL, un respaldo y los logs. La firma del operador se comprueba contra un
vector fijo (anexo B del plan), y el CLI `invites` se prueba contra la app real: su `fetch` entrega
cada petición con `inject`, así que la firma que arma el CLI es la que verifica el relayer. Cuatro
tests más (`test/cli/invitesHttp.test.ts`) lo hacen por HTTP de verdad, con la app escuchando en un
puerto de la máquina y el `fetch` de Node, y uno de ellos lanza el binario en otro proceso.

Los del índice de eventos (`test/events/`) usan un RPC de mentira que se comporta como se midió el
de testnet: recorre 10.000 ledgers por llamada, devuelve cursor aunque la página venga vacía, lo
repite en la punta y falla fuera del rango que conserva. Sobre él se comprueba que cada evento queda
una sola vez —páginas que se cortan a mitad de un ledger, dos indexadores sobre la misma base, un
evento repetido con otro contenido—, que cada hueco queda anotado con su tramo exacto, y que lo que
no tiene la forma esperada no se guarda. Los decodificadores se prueban contra tres eventos reales
de testnet (`test/fixtures/events-v1.json`). Tres tests más corren el indexador en **otro proceso**
y lo matan con `SIGKILL`: uno en un momento al azar y dos dentro de la transacción que confirma una
página, con los eventos escritos y el cursor todavía sin mover. Al reabrir la base no falta ni
sobra ningún evento.


El test de respaldo y restauración parte de una instantánea versionada,
`test/fixtures/relayer-v1.snapshot.db`, con su `.sha256`. Su receta está en
`test/helpers/fixture.ts` y se regenera con `npm run fixture -- --force`; un test comprueba que el
archivo versionado contiene exactamente lo que produce la receta.

Integración real contra testnet (firma transacciones de verdad y consume cupos):

```bash
export RELAYER_ADMIN_SECRET=$(stellar keys show raiz-admin-signer)
RELAYER_IT=1 npm run test:it
```

Necesita: red hacia `soroban-testnet.stellar.org` y `horizon-testnet.stellar.org`, la cuenta admin
con XLM y ≥ 40 USDC de Blend (ver runbook), la clave del secret como firmante vigente de esa cuenta
(es lo primero que comprueba la suite) y `config/deployments.testnet.json` igual al deploy vigente.
Timeout por test: 180 s. La credencial de residente la obtiene canjeando una invitación que el
propio test emite por la API firmada, con una llave de operador que crea para esa corrida y que
solo existe en la memoria del proceso.

**Sonda** contra la red real, **sin secretos** y sin enviar nada (`scripts/sonda.ts`):

```bash
npm run sonda                        # testnet; RPC_URL / HORIZON_URL opcionales
SONDA_OUT=sonda.json npm run sonda   # además deja el resultado en JSON
```

Responde a lo que los tests unitarios no pueden ver —¿esta versión, con el SDK del lockfile,
entiende la red de hoy?— ejecutando los caminos del servicio: `getHealth` y `getNetwork`,
`networkInfo()`, `getLatestLedger()` decodificando el ledger (el canario del XDR), `GET /v1/health`
con la app real en memoria y un firmante desechable (por eso ahí sale `signerAuthorized: false`),
`Pool.get_merchant` por simulación, la lectura previa del canje de una invitación
(`Governance.mint_resident` simulada para una dirección nueva y para un territorio que no existe;
con `SONDA_RESIDENTE=<dirección>`, también para una que ya es residente), y las lecturas con las
que el [diario](#cómo-se-decide-qué-pasó-con-un-sobre) decide qué pasó con un sobre: `getTransaction` de un hash que la red no conoce (con la hora del
último ledger y la del más antiguo que conserva el RPC), la secuencia de la cuenta admin y la
búsqueda por hash en Horizon. Después corre el [indexador de eventos](#índice-de-eventos) de
producción contra el `getEvents` de la red, sobre una base en memoria: lee desde lo más antiguo que
conserva el RPC hasta la punta, vuelve a preguntar en la punta, comprueba que un punto de partida
anterior a la retención deja anotado su hueco y, como el Pool y el Treasury pueden no haber emitido
nada esa semana, lee con el mismo filtro los `transfer` del SAC de USDC: eventos reales, que tienen
que pasar las comprobaciones de cabecera y quedar anotados como no decodificables. Al final mide —no calcula— el TTL de la instancia y del
código de cada contrato de `deployments`, con la cadencia real de la red. Sale con código 1 si
alguna comprobación falla; con `SONDA_TTL_MIN_DIAS=7` también si a alguna entrada le quedan menos
de 7 días.

Si el TTL sale corto o archivado, el remedio es el [runbook de TTL](#runbook-restaurar-y-extender-el-ttl-de-la-demo).

En CI es el workflow [`sonda`](.github/workflows/sonda.yml): corre en cada PR, en cada push a
`main` y **a diario**. Testnet estrena cada protocolo semanas antes que mainnet, así que un upgrade
que rompa la decodificación pone ese job en rojo el mismo día. Tras un upgrade de protocolo: si la
sonda pasa, sube `VERIFIED_PROTOCOL`; si falla, actualiza `@stellar/stellar-sdk` y vuelve a correrla.

### Tests del despliegue

Tres workflows prueban la imagen y `compose.yaml`, que `npm test` no puede levantar:

- [`compose-boot`](.github/workflows/compose-boot.yml), **en cada push y sin secretos**: construye
  la imagen del commit, crea una cuenta de un solo uso, la fondea con friendbot, la pone como admin
  en un archivo de despliegue de CI y levanta `compose.yaml` tal cual. Comprueba `/v1/live`;
  `/v1/health` con `ok: true`, `protocolVerified: true` y firmante autorizado; que `migrate` dejó la
  base en la versión de esquema de ese commit; que el cursor del índice de eventos avanza; que el
  operador emite un código por su API firmada; y, sobre el contenedor que corre, sus restricciones
  (usuario, raíz de solo lectura, capacidades, puerto en `127.0.0.1`, volumen) y las etiquetas de la
  imagen. Después reinicia el contenedor y comprueba que el estado sigue ahí: la invitación, el
  punto de control de la auditoría (con `audit verify --checkpoint`, desde dentro del contenedor),
  las fuentes del índice y el esquema. Como no usa secretos, corre también en forks.
- [`testnet-e2e`](.github/workflows/testnet-e2e.yml), **a mano y al etiquetar**, en el entorno
  protegido `testnet` (secreto `RELAYER_ADMIN_SECRET`): levanta `compose.yaml` con el firmante real,
  emite un código con una llave de operador creada en el job, lo canjea para una cuenta nueva y lee
  la transacción de la red, sin pasar por el relayer, para comprobar que es
  `Governance.mint_resident` para esa cuenta y ese territorio. Un segundo canje del mismo código,
  para otra dirección, tiene que dar `409`. Deja `e1-redeem.json` con el hash, el ledger, el enlace
  a Stellar Expert, el contrato, el territorio, la versión y el digest de la imagen. **Cada pasada
  emite una credencial de verdad** en el territorio de la demo, a nombre de una cuenta nueva que
  nadie usa; la comisión la paga la cuenta de la demo. Los cupos de la demo no se tocan: esta
  pasada cuenta los suyos en su propia base, que se borra al terminar.
- [`release`](.github/workflows/release.yml), **al empujar un tag `v*`**: publica la imagen en GHCR
  con procedencia y SBOM, genera su atestación y llama a `testnet-e2e` con esa imagen, traída por su
  digest. El tag tiene que ser el de la versión de `package.json` (`v0.4.0`, o un ensayo
  `v0.4.0-rc.1`). No se publica ningún tag `latest`.

Lo que hacen los dos primeros está en `scripts/deploy/` y se puede correr fuera de GitHub
(`npm run boot`, `npm run e2e`; cada script dice cómo en su cabecera). `test/deploy/` prueba esos
scripts sin Docker —el canje completo, contra la red de mentira del diario— y fija lo que prometen
`Dockerfile`, `compose.yaml` y los workflows: imagen base por digest, `npm ci --ignore-scripts`,
acciones fijadas por SHA, permisos mínimos y qué workflow ve qué secreto.

---

## Docker y Fly.io

### Docker Compose: el despliegue de referencia

[`compose.yaml`](compose.yaml) levanta el relayer en una sola máquina, con la base en un volumen:

```bash
cp .env.example .env    # y dentro: RELAYER_ADMIN_SECRET, OPERATOR_KEYS y RELAYER_IMAGE
docker compose up -d
curl -s http://127.0.0.1:8080/v1/health | jq .
```

`RELAYER_IMAGE` es la imagen que se va a correr. No hay una por defecto: se dice siempre, y mejor
por su digest (`ghcr.io/juanwimmin/raiz-relayer@sha256:…`, el que publica cada versión). Para
probar una construida aquí: `docker build -t raiz-relayer:local .` y `RELAYER_IMAGE=raiz-relayer:local`.

Qué hace:

- **`migrate` y `relayer`.** `migrate` corre una vez, aplica las migraciones pendientes y termina;
  `relayer` solo arranca si `migrate` terminó bien. Al cambiar de imagen pasa lo mismo: primero se
  migra (con una instantánea previa en el volumen) y después arranca la versión nueva. `migrate` no
  recibe el `.env`: para migrar no hace falta ninguna clave.
- **La base** vive en el volumen con nombre `raiz-relayer-data`, montado en `/data`. No lo cambies
  por una carpeta compartida de red ([Base de datos](#base-de-datos-sqlite)). `docker compose down`
  lo conserva; `docker compose down --volumes` lo borra, con todo el estado.
- **El puerto** se publica solo en `127.0.0.1:8080`. Para abrirlo a otras máquinas pon delante un
  proxy con TLS y dile al relayer de dónde sale la IP del cliente
  ([La IP del cliente](#la-ip-del-cliente)): sin eso, todos los clientes comparten cupo.
- **El contenedor** corre como el usuario `node`, con la raíz de solo lectura, `/tmp` en memoria,
  sin capacidades de Linux y sin poder ganar privilegios nuevos. Lo único que escribe es `/data`.
- **Una sola instancia** por cuenta firmante: no subas réplicas de `relayer`. Dos procesos con la
  misma cuenta se pisan el número de secuencia (más abajo, [por qué](#flyio)).
- **Al parar** (`docker compose stop`), el relayer termina lo que tiene en la cola antes de salir;
  Compose le da 120 s.

Los valores de `.env` van **sin comillas** (`OPERATOR_KEYS=[{"id":…}]`, tal cual): así los leen
igual Compose y `docker run --env-file`. `DATABASE_PATH`, `HOST` y `PORT` los fija `compose.yaml` y
no se toman de `.env`: de ellos dependen el volumen, el puerto publicado y el `HEALTHCHECK` de la
imagen.

Los comandos de operación corren dentro del contenedor. La raíz es de solo lectura, así que lo que
escriban va a `/data`:

```bash
docker compose logs -f relayer
docker compose exec relayer node dist/cli.js audit verify
docker compose exec relayer node dist/cli.js backup /data/respaldo.db
docker compose cp relayer:/data/respaldo.db . && docker compose cp relayer:/data/respaldo.db.sha256 .
```

Este despliegue se prueba en cada push: ver [Tests del despliegue](#tests-del-despliegue).

### Sin Compose

```bash
docker build -t raiz-relayer .
docker volume create raiz-relayer-data
# 1) Migrar: la primera vez, y en cada actualización que traiga migraciones.
docker run --rm -v raiz-relayer-data:/data raiz-relayer node dist/cli.js migrate
# 2) Arrancar, con el mismo volumen.
docker run --rm -p 8080:8080 -v raiz-relayer-data:/data -e NETWORK=testnet \
  -e RELAYER_ADMIN_SECRET="$(stellar keys show raiz-admin-signer)" raiz-relayer
```

La base vive en `/data/relayer.db`. Usa un volumen con nombre, no una carpeta compartida de red: ver
[Base de datos](#base-de-datos-sqlite). Sin el paso 1 el contenedor sale con código 1 y lo dice en
el log.

Para que alguien pueda obtener la credencial de residente hace falta además `OPERATOR_KEYS`, con
la clave pública del operador ([Invitaciones](#invitaciones)). Sin ella el relayer arranca y todo
lo demás funciona, pero no se emiten códigos y nadie puede canjear.

### Fly.io

> **Fly.io y `main`:** lo que sigue describe la app `raiz-relayer`, que corre la **0.3.1** contra los
> contratos v1 y no usa base de datos. No despliegues `main` en ella: desde que el estado va a
> SQLite hace falta un volumen, que ese `fly.toml` todavía no declara. El despliegue de la 0.4.0 va
> a otra app, con volumen.

Fly.io (región `iad` — Ashburn; `bog` y `mia` están deprecadas en Fly y no admiten máquinas nuevas — `fly.toml` incluido):

```bash
fly launch --no-deploy            # usa el fly.toml existente; no crees Postgres ni Redis
fly secrets set NETWORK=testnet \
  RELAYER_ADMIN_SECRET="$(stellar keys show raiz-admin-signer)"
fly deploy --ha=false             # ← SIEMPRE con --ha=false
```

`raiz-admin-signer` es la identidad del firmante vigente de la cuenta admin (la cuenta sigue siendo
la de `deployments.admin`). Si el secret no puede firmar por esa cuenta la máquina no arranca: mira
`fly logs` (línea `fatal` con el motivo) y el [runbook de rotación](#runbook-rotación-de-la-clave-del-admin).

**De la 0.3.0 a la 0.3.1** no cambia ninguna variable ni ningún secret: `fly deploy --ha=false` y
comprobar en `/v1/health` que `version` es `"0.3.1"`, `ok` es `true` y `protocolVersion` es el de la
red (30 en testnet desde noviembre de 2026).

**Al pasar de la 0.2.0 a la 0.3.0** el secret `RELAYER_APP_KEY` deja de usarse. El orden importa:

1. Despliega la 0.3.0 (`fly deploy --ha=false`) **sin tocar el secret** y comprueba `version: "0.3.0"`
   en `/v1/health`. Mientras siga definido, el relayer lo ignora y escribe un `warn` en cada arranque.
2. Solo cuando des la 0.3.0 por buena, bórralo: `fly secrets unset RELAYER_APP_KEY` (Fly reinicia la
   máquina; en la 0.3.x los contadores viven en memoria y vuelven a cero).

Al revés no: la 0.2.0 exige ese secret y no arranca sin él, así que borrarlo con ella en marcha —o
volver a ella después de borrarlo— deja la máquina en crash-loop. Para una vuelta atrás hay que
reponerlo con el **mismo valor** que llevan los APK publicados.

Los cupos por IP se cambian sin tocar código, como cualquier otra variable (`[env]` de `fly.toml` o
`fly secrets set FAUCET_PER_IP_DAILY=40`): ver [Límites y cupos](#límites-y-cupos).

**Por qué una sola máquina:** el relayer mantiene **una cola serializada por cuenta admin**. Hay una
única cuenta admin y, por tanto, un único sequence number en la red. Con dos máquinas cada una
lleva su propia cola y se pisan la secuencia: `txBadSeq` intermitentes, reintentos que no arreglan
nada y cupos diarios duplicados (cada máquina lleva los suyos, en su propia base). `fly deploy` sin `--ha=false`
crea dos máquinas por defecto. `fly.toml` fija `min_machines_running = 1`,
`auto_stop_machines = "off"` y `kill_timeout = 120` para que el `SIGTERM` pueda drenar la cola.

**Apagado ordenado:** ante `SIGTERM`, el proceso cierra el servidor HTTP y drena la cola con un
**tope total de 100 s** para las dos fases (Fastify 5 espera a las respuestas en vuelo, y esas
esperan a la cola, así que `app.close()` solo no bastaría como límite). Si al vencer quedan
conexiones abiertas se cortan (`closeAllConnections`) antes de salir, siempre por debajo de los
120 s de `kill_timeout`.

**Health check del proxy:** `[[http_service.checks]]` apunta a **`/v1/live`** (proceso vivo, sin
red), no a `/v1/health`. Si sondeara `/v1/health`, una caída de Stellar (503) haría que Fly
sacara al relayer de servicio justo cuando la app necesita leer `ok:false` para desactivar el
flujo admin. El `HEALTHCHECK` del Dockerfile sigue el mismo criterio.

---

## Límites y cupos

| Recurso | Límite | Ámbito |
|---|---|---|
| Cualquier ruta (incluidos 404 y `/v1/live`) | 60 req/min | por IP ([de dónde sale](#la-ip-del-cliente)) |
| `POST /v1/faucet` | 1 cada 10 min | por `address` |
| `POST /v1/faucet` | 10/día (UTC) | por IP |
| `POST /v1/faucet` | 50/día (UTC) | global |
| `POST /v1/register-merchant` | 10/día (UTC) | por IP |
| `POST /v1/register-merchant` | 20/día (UTC) | global |
| `POST /v1/invites/redeem` | 20 credenciales/día (UTC) | global |
| `POST /v1/invites/redeem` | 10 canjes rechazados/hora | por IP; los canjes que salen bien no cuentan |
| `POST /v1/vault/*` | 20/día (UTC) conjunto | por IP |
| `POST /v1/vault/*` | 20/día (UTC) conjunto | global |
| Cola | 20 jobs en espera | global (`503 QUEUE_FULL`) |
| Body | 8 KB (64 KB en `/v1/operator/*`) | por request |

Todos son configurables por entorno ([variables](#variables-de-entorno)); los de la tabla son los
valores por defecto.

Aclaraciones:

- **Cupos por IP (desde la 0.3.0).** Como ya no hay API key, cualquiera puede llamar; sin ellos una
  sola IP podría agotar el cupo global del día y dejar sin servicio a los demás. Usan la misma clave
  que el limitador por minuto ([el seudónimo del día de la IP](#la-ip-del-cliente), IPv6 agrupado
  por /64) y la misma ventana que los globales (día UTC). El `429` dice cuál se agotó:
  `Cupo agotado (faucet diario de esta red/IP)…`
  frente a `Cupo agotado (faucet diario global)…` (el nombre va también en `details.limit`). Con
  los dos agotados se nombra el global: cambiar de red ya no serviría.
- **Eventos y redes compartidas.** Todos los teléfonos que salen por la misma IP pública —el wifi
  de un evento, la NAT de una operadora— comparten el cupo por IP. Antes de una demo con muchos
  dispositivos en la misma red, súbelo (`FAUCET_PER_IP_DAILY`, `REGISTER_PER_IP_DAILY`,
  `VAULT_PER_IP_DAILY`) y, si hace falta, también el global.
- **Canjes de invitación.** No tienen cupo diario por IP: los canjes aceptados ya están acotados
  por los códigos que emitió el operador y por el global del día (`RATE_MINT_DAILY`), y así una
  jornada de inscripción detrás de una sola red no se bloquea. Lo que se limita por IP son los
  **rechazos**: 10 por hora (`REDEEM_FAILURES_PER_IP_PER_HOUR`). Cuenta todo rechazo por el estado
  del código —no existe, revocado, vencido, de una llave retirada, ya canjeado o en uso por otra
  dirección—. No cuentan un código mal formado (un error de tecleo: `400`), `ALREADY_RESIDENT` (el
  problema es la dirección), un fallo de la red ni un cupo. Agotado el límite, esa IP recibe `429`
  también con códigos buenos, hasta una hora después de su primer rechazo.
- **Vault:** por defecto el cupo por IP (20) es igual al global (20), así que ahí una sola IP sí
  puede gastar el cupo del día. Baja `VAULT_PER_IP_DAILY` si quieres el mismo reparto que en los
  demás.
- El SOW dice "20/día global" para register/mint; se implementa como **20 por endpoint**
  (contadores independientes), que es la lectura más útil operativamente.
- Los cupos se guardan **en la base de datos**: un reinicio o un redeploy no los devuelve. La
  ventana de 10 minutos de una dirección sigue contando desde su primer uso y los diarios, hasta las
  00:00 UTC. Hasta la 0.3.1 vivían en memoria y un reinicio los ponía a cero. El limitador de 60
  por minuto sí sigue en memoria: su ventana dura menos que un reinicio.
- Los cupos de una petición (por address, por IP y global) se **consumen juntos, después de la
  validación y los preflights y justo antes de entrar en la cola de envío**, en una sola transacción:
  o quedan consumidos todos o ninguno, también si el proceso muere en ese momento. Lo que se detecta antes
  no quema cupo: un `400` y los errores de preflight (`ACCOUNT_NOT_FOUND`, `NO_TRUSTLINE`,
  `TRUSTLINE_DEAUTHORIZED` y `FAUCET_EMPTY` en el faucet; `MERCHANT_EXISTS` en el registro;
  `ALREADY_RESIDENT` y `BARRIO_ADMIN_NOT_SET` en el canje). Un código rechazado tampoco gasta el
  cupo de credenciales; lo que gasta es uno de los rechazos por hora de esa IP. Lo que solo aparece
  al simular la transacción —ya dentro del envío— **sí** consume cupo: `BARRIO_NOT_FOUND`, los
  `CONTRACT_ERROR` del vault; y también un `TX_TIMEOUT` (la tx puede aplicarse después y no debe
  poder repetirse gratis).
- Los cupos **no se devuelven** cuando la tarea termina sin aplicarse (un `RPC_UNREACHABLE` a mitad
  del envío, un `TX_EXPIRED`, un reinicio antes de firmar): reintentar consume otra vez. Reintentar
  **con la misma `idempotency-key`** una operación que sí se aplicó, o que sigue en vuelo, no
  consume nada: la respuesta sale del [diario](#diario-de-tareas). En el canje pasa lo mismo sin
  cabecera: el código que no llegó a canjearse vuelve a quedar libre, pero la credencial del cupo
  del día que gastó ese intento no vuelve.

---

## La IP del cliente

El relayer usa la IP de quien llama para una sola cosa: repartir los cupos entre redes. No la guarda
y no la escribe en ningún log.

### De dónde sale

Es configuración explícita: el cliente no elige su clave de IP.

| `CLIENT_IP_SOURCE` | La IP del cliente es… | Para |
|---|---|---|
| `socket` (por defecto) | la dirección de la conexión. Las cabeceras se ignoran todas | un relayer que recibe a los clientes directamente |
| `header` | el valor de la cabecera `CLIENT_IP_HEADER`, **solo** si la conexión viene de un proxy de `TRUSTED_PROXY_CIDRS`. Desde cualquier otra dirección la cabecera se ignora y vale la de la conexión | un relayer detrás de un proxy inverso |

Con `header` hacen falta las otras dos variables, o el proceso no arranca. Si la cabecera trae
varios valores vale el último, que es el que añadió el proxy; los anteriores los pudo escribir el
cliente. Se admite un solo salto: con varios proxies encadenados, el más cercano al relayer tiene
que escribir una cabecera de un solo valor con la IP del cliente.

**Detrás de un proxy, el valor por defecto no sirve:** con `socket` todas las peticiones llegan con
la dirección del proxy y comparten un único cupo. Pasa lo mismo si publicas el puerto de un
contenedor a través de un NAT que no conserva el origen. El error contrario se avisa: si en modo `header`
llega la cabecera desde una conexión que no está en `TRUSTED_PROXY_CIDRS`, el relayer la ignora y
escribe un `warn` (una vez por proceso), porque lo más probable es que la lista esté mal.

En Fly.io, `fly.toml` declara lo que se midió el 2026-12-08 en la app desplegada: fly-proxy llega a
la máquina desde `172.16.0.0/12` y escribe `Fly-Client-IP`, pisando lo que mande el cliente.

```toml
CLIENT_IP_SOURCE = "header"
CLIENT_IP_HEADER = "fly-client-ip"
TRUSTED_PROXY_CIDRS = "172.16.0.0/12"
```

Antes de calcular nada la IP se normaliza: una IPv6 se agrupa por su /64 (si no, un solo cliente
tendría 2^64 claves) y una IPv4 escrita como IPv6 (`::ffff:a.b.c.d`) es la misma clave que la IPv4.
Una petición sin dirección reconocible cae siempre en la misma clave; nunca estrena una.

### Qué se guarda

La clave de los cupos por IP, y lo que aparece en los logs en lugar de la IP, es un **seudónimo
del día**:

```
HMAC-SHA-256(sal del día, IP normalizada), recortado a 22 caracteres (base64url)
```

La sal son 32 bytes aleatorios, una por día UTC, guardada en la base (`daily_salts`). Por eso el
seudónimo de una IP no cambia con un reinicio, y sí cambia cada día.

| Dato | Dónde está | Cuánto dura |
|---|---|---|
| IP en claro | en memoria | lo que tarda en calcularse el seudónimo de la petición |
| Seudónimo | `quota_windows`, como clave del cupo por IP | hasta que vence su ventana: el día UTC, más la hora que puede tardar la purga |
| Seudónimo | logs (`req.client`) | lo que conserve los logs quien opera el relayer |
| Sal del día | `daily_salts` | dos días: se conservan la de hoy y la de ayer |

Una pasada de mantenimiento borra lo vencido al arrancar y después cada hora, haya tráfico o no.
Borrada la sal de un día, nadie —tampoco quien opera el relayer— puede comprobar a qué IP
correspondía un seudónimo de ese día. La base corre con `secure_delete`, así que lo borrado se
sobrescribe con ceros, y la misma pasada vacía el WAL; hay un test que busca los bytes de la sal en
el archivo y en el WAL después de purgarla.

### Qué se escribe en los logs

| De… | Se escribe | Nunca |
|---|---|---|
| una petición (`req`) | método, **ruta registrada** (`/v1/faucet`; `null` en un 404) y seudónimo (`client`) | la IP, el puerto, `host`, la URL que mandó el cliente (ruta, parámetros y query), las cabeceras, el cuerpo |
| una respuesta | código de estado y duración | el cuerpo |
| un error (`err`) | tipo, mensaje, pila, código y causa | sus demás propiedades: el error de un cliente HTTP suele llevar colgada la petición entera |
| una simulación fallida (`simError`, nivel `debug`) | el error del host (`HostError: Error(Auth, InvalidAction)`) y cuántos caracteres se omitieron | el resto del texto: trae el registro de eventos, y con él los argumentos de la llamada (el nombre y las coordenadas de un comercio, por ejemplo) |

Las líneas del envío (`submit`, `send`, `poll`) llevan el nombre de la operación, el hash y el
resultado, no sus argumentos. Un test registra un comercio de punta a punta con el log en `trace` y
falla si en lo escrito aparece la IP, el nombre o una coordenada.

### Lo que esto no es

- **Es seudonimización, no anonimato.** Mientras existe la sal de un día —dos días— quien tenga la
  base puede probar las 2^32 direcciones IPv4 y dar con la que produce un seudónimo. Lo que se gana
  es otra cosa: un log o un respaldo filtrados no traen direcciones, y pasados dos días el vínculo
  ya no se puede reconstruir.
- **Los respaldos conservan lo que había.** Una instantánea (`backup`, y las automáticas
  `pre-migrate` y `pre-restore`) guarda las sales y los seudónimos del momento en que se sacó, y
  nadie las purga. Quien quiera mantener el plazo de dos días tiene que borrar las suyas.
- **Con el relayer apagado no se purga nada.** Lo primero que hace al arrancar es ponerse al día.
- **Borrar no es triturar.** Lo borrado se sobrescribe dentro del archivo de la base; los bloques
  que el sistema de archivos ya había liberado (un WAL truncado, por ejemplo) quedan fuera de su
  alcance.
- **El proxy que está delante ve las IP.** Lo que registre la plataforma (Fly, un balanceador) no
  lo decide el relayer.
- **El mensaje de un error inesperado se escribe tal cual.** Si una librería mete en su mensaje un
  dato de la petición, ese dato sale en el log. Los errores que el relayer conoce no lo hacen.
- **Las direcciones Stellar no son un dato oculto:** aparecen en algunas líneas (y son públicas en
  la red).

---

## Modelo de amenazas (testnet, honesto)

Este servicio protege **una cosa**: que la clave admin no viaje en el APK. Todo lo demás son
mitigaciones de abuso, no autenticación. Desde la 0.3.0 es, sin disimulo, un **servicio público de
testnet**, como friendbot: no sabe quién llama ni comprueba que sea dueño de la dirección que envía.
Desde la 0.4.0 hay una excepción, la credencial de residente, que exige un código emitido por el
operador.

### Qué puede hacer cualquiera

Cualquiera con `curl` —no hace falta la app— puede pedir al relayer que firme como admin, dentro de
los cupos:

- **Pedir el faucet**: 20 USDC de testnet para cualquier cuenta `G…` que exista y tenga trustline, o
  para cualquier smart account `C…` desplegada.
- **Registrar un comercio**: cualquier dirección, en cualquier barrio, con el nombre, la categoría y
  las coordenadas que quiera; queda `verified = true`. Lo que no puede es sobrescribir uno que ya
  existe (`MERCHANT_EXISTS`).
- **Mover el fondo ocioso** de un barrio entre líquido y Blend (`vault/deposit`, `vault/redeem`),
  siempre dentro del colchón que impone el contrato. No puede sacarlo del protocolo.

**Lo que ya no puede cualquiera: acuñar un residente.** Hasta la 0.3.1 bastaba un `curl` para dar a
cualquier dirección el soulbound de cualquier barrio, y un residente vota. Desde la 0.4.0 la
credencial solo se emite al canjear un [código de invitación](#invitaciones) que emitió el
operador, y para el territorio de ese código. Sigue sin ser KYC —nadie comprueba que esa persona
viva ahí—: lo que cambia es que hace falta un código, y los códigos los reparte alguien.

Tampoco hay prueba de propiedad del `address`: un tercero puede registrar como comercio una
dirección ajena antes que su dueño, y quien tiene un código de invitación puede canjearlo para la
dirección que quiera. En testnet el daño posible es una demo rota y datos basura on-chain, no
dinero.

### Qué lo acota

- **Cupos del lado del servidor** ([tabla](#límites-y-cupos)):
  - por IP y minuto: 60, en cualquier ruta (los 404 también cuentan);
  - por IP y día: faucet 10, registro 10, vault 20. Una sola IP ya no puede agotar el cupo global
    de faucet ni de registro;
  - por IP y hora: 10 canjes de invitación rechazados;
  - por dirección: 1 faucet cada 10 min, un soulbound por dirección y para siempre
    (`ALREADY_RESIDENT`, nunca se re-mintea) y un comercio por dirección (`MERCHANT_EXISTS`);
  - globales por día: faucet 50, registro 20, credenciales 20, vault 20. Son el techo de lo que el
    relayer firma en un día, lo pida quien lo pida: 1 000 USDC de faucet, 20 comercios, 20
    residentes.
- **La credencial de residente exige una invitación** ([Invitaciones](#invitaciones)):
  - el endpoint anónimo está cerrado, con llaves de operador configuradas o sin ellas;
  - un código vale una vez: canjes simultáneos del mismo código acaban en una sola emisión, y uno
    ya canjeado, revocado, vencido o de una llave retirada se rechaza;
  - emitir y revocar códigos exige la firma de una llave del operador, atada a ese despliegue, a esa
    ruta y a ese cuerpo, y que no se puede repetir; el relayer solo tiene la clave pública;
  - los códigos no están en reposo en ninguna parte del servidor: la base guarda su hash, y ni los
    logs ni la auditoría llevan el código;
  - emisión, revocación y canje quedan en un registro de solo inserción, encadenado.
- **La clave de IP no la elige el cliente.** De dónde sale es [configuración explícita](#la-ip-del-cliente):
  la dirección de la conexión o, detrás de un proxy, una cabecera que solo se acepta si la conexión
  viene de ese proxy. Ninguna otra cabecera cuenta (`X-Forwarded-For` tampoco) y Fastify corre sin
  `trustProxy`. IPv6 se agrupa por /64.
- **Los cupos sobreviven a un reinicio.** Están en la base de datos y se consumen en una
  transacción: reiniciar el relayer —o tumbarlo— no devuelve cupo a nadie.
- **Una operación no se aplica dos veces porque el relayer se caiga.** Cada sobre se escribe en el
  [diario](#diario-de-tareas) antes de enviarse y no se firma otro mientras no se sepa qué pasó con
  él; un reintento con la misma `idempotency-key` devuelve lo que pasó en la cadena.
- **El faucet exige que el destino exista en la red.** Una `G…` tiene que estar creada (friendbot)
  y con trustline; una `C…` tiene que estar **desplegada** (`404 ACCOUNT_NOT_FOUND` si no). Derivar
  direcciones de contrato es gratis; desplegarlas cuesta XLM y una transacción por dirección, así
  que no sirven para rotar destinos y saltarse la ventana por address.
- **Lista blanca de 6 contratos** (los 5 de RAÍZ + el SAC de USDC que exige el faucet; el SOW
  decía "5", la desviación es esta): `submit()` rechaza cualquier otro `contractId`. El relayer no
  es un firmante genérico: solo construye las operaciones de arriba, con argumentos validados (zod
  estricto, body ≤ 8 KB) y `verified` / `admin` fijados por el servidor.
- **Sin CORS, y solo JSON.** No se emiten cabeceras `Access-Control-*` ni se responde al preflight,
  y un body solo se interpreta si llega como `application/json`, el tipo que obliga al navegador a
  hacer ese preflight. Una web de terceros no puede usar los navegadores de sus visitantes para
  repartir peticiones entre muchas IP. La app nativa no necesita CORS.
- **Anti doble gasto** en el pipeline: reenviar el mismo envelope siempre es seguro; solo se
  reconstruye con secuencia nueva si la tx anterior es `NOT_FOUND` y su `maxTime` venció.
- **La clave que firma solo está en env** (`RELAYER_ADMIN_SECRET`); al arrancar el proceso
  verifica on-chain que esa clave puede firmar por la cuenta admin (`deployments.admin`) y se niega
  a arrancar si no; los logs no llevan secretos, cabeceras ni cuerpos
  ([qué se escribe](#qué-se-escribe-en-los-logs)).
- **La clave maestra del admin estuvo expuesta, y se rotó.** La clave maestra de la cuenta admin
  estuvo embebida en el APK 0.1.0 de la app (`DEMO_ADMIN_SECRET`): quien tuviera ese APK podía
  extraerla y firmar como admin del protocolo. El **2026-10-04 se rotó**: la cuenta admin conserva
  su dirección (`GBLS7PL5…`, la que guardan los contratos), la clave maestra queda con **peso 0**
  —ya no autoriza nada— y el relayer firma con un firmante nuevo (`GB42NCO6…`) que nunca estuvo en
  un APK. La rotación corta el acceso de ahí en adelante; no deshace lo que se hubiera firmado con
  la clave vieja mientras fue válida (el historial de la cuenta es público en Horizon).
  Procedimiento: [runbook](#runbook-rotación-de-la-clave-del-admin).

### Qué NO impide

- **Un atacante con muchas IPs.** Los cupos por IP reparten el servicio entre redes distintas; no
  frenan a quien tiene varias (VPN, proxies; un `/48` de IPv6 son 65 536 claves). Con cinco IPs se
  agota el faucet del día y con dos, el registro. Lo único que no puede superar son los
  cupos globales: el daño de un día tiene techo, pero ese día los usuarios legítimos se quedan sin
  servicio. Es una denegación barata.
- **Vaciar el faucet.** 50 faucets diarios son 1 000 USDC, lo que aporta un re-fondeo: con abuso
  sostenido la cuenta admin se queda sin USDC y hay que rellenarla a mano
  ([runbook](#runbook-re-fondear-el-faucet)).
- **Comercios falsos.** Hasta 20 al día.
- **Un código en manos de otra persona.** El código es al portador: quien lo tenga —porque se lo
  reenviaron, lo fotografió o lo encontró— lo canjea para su dirección, y el contrato no tiene forma
  de retirar un soulbound. Tampoco se comprueba que la dirección sea de quien canjea.
- **Un operador que emite de más, o su llave en otras manos.** Quien tiene la clave secreta de una
  llave activa emite los códigos que quiera, hasta el cupo de credenciales del día. La auditoría lo
  deja escrito; no lo impide. Si la llave se compromete hay que
  [retirarla](#si-la-llave-del-operador-se-compromete).
- **Bloquear los canjes de una red.** Diez canjes rechazados en una hora —códigos inventados, pero
  bien formados— dejan a esa IP, y a todos los que salen por ella, sin poder canjear hasta que pase
  la hora.
- **Una auditoría reescrita por quien tiene el archivo.** La cadena detecta una fila alterada o
  quitada de en medio; quien puede escribir en la base puede recalcularla entera o recortarla por
  el final, y eso solo se nota contra un [punto de control](#auditoría) guardado fuera.
- **Gastar el cupo de vault desde una sola IP.** Su cupo por IP es igual al global por defecto
  (20): una IP puede consumir las operaciones del día y dejar la pantalla Yield sin poder mover
  fondos hasta las 00:00 UTC. No se pierde nada, pero se bloquea.
- **Gastar cupo con peticiones que fallan.** Lo que se rechaza al simular la transacción consume
  cupo igualmente ([Límites y cupos](#límites-y-cupos)): 10 registros en un barrio que no existe
  responden `404` y aun así agotan el cupo de registro de esa IP; desde dos IPs, el global del día.
  El cupo de credenciales no se gasta así: solo lo consume un canje con un código válido.
- **Redes compartidas.** El cupo por IP es por red, no por persona: tras una NAT grande, un usuario
  honesto puede encontrarse el cupo gastado por sus vecinos (y los 60/min, compartidos).
- **Lo que sigue en memoria.** El limitador de 60 por minuto se pierde con un reinicio: su ventana
  dura menos que un arranque.
- **Repetir una operación sin `idempotency-key`.** Sin key, el relayer no puede saber que dos
  peticiones iguales son la misma: se ejecutan las dos (y las acotan los cupos).
- **Un sobre del que nadie puede decir qué pasó.** Si el relayer está caído más tiempo del que el
  RPC y Horizon conservan su historia, la operación queda [en revisión](#runbook-una-tarea-en-revisión)
  hasta que la cierre una persona.
- **Relacionar las peticiones de un mismo día.** El seudónimo de una IP es estable durante el día
  UTC: quien lea los logs sabe que dos peticiones vinieron de la misma red, aunque no de cuál. Y
  mientras la sal existe, quien tenga la base puede [deshacer el seudónimo](#lo-que-esto-no-es).

### Por qué se quitó la API key

Hasta la 0.2.0 los `POST` exigían una API key estática en la cabecera `x-raiz-app-key`. Esa key
viajaba **dentro del APK** y se extrae en minutos: quien quisiera abusar la tenía, y a quien no la
tenía ya lo frenaban los cupos. Era seguridad aparente —no autenticaba a nadie— y obligaba a
publicar un APK con una credencial dentro, justo lo que el SOW promete que no hay ("zero secrets").

En la 0.3.0 se eliminó. El relayer queda como lo que ya era en la práctica, un servicio público de
testnet, y todo lo que lo protege está del lado del servidor; a cambio se añadieron los cupos
diarios por IP. Los APK ya publicados siguen enviando la cabecera: el relayer la ignora.

### Camino a mainnet: autenticación por wallet

**Nada de lo anterior es seguridad de mainnet.** No hay firma del usuario, ni KYC, ni límites por
identidad. Lo que falta está **planificado, no implementado**:

- **Autenticación por wallet, sin secretos compartidos**:
  [SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md) para
  cuentas `G…` y
  [SEP-45](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0045.md) para
  cuentas de contrato `C…` (las wallets passkey). La wallet firma un reto y el relayer le emite una
  **sesión JWT**.
- **Cada petición solo puede actuar sobre la dirección autenticada**: faucet, alta de comercio o de
  residente para *tu* dirección, no para la de otro.
- **Cupos por wallet**, además de los de IP y los globales.
- **KYC de residentes**
  ([SEP-12](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0012.md)) en
  lugar de la invitación al portador: una sesión demuestra que controlas una dirección, y un código,
  que alguien te lo dio; ninguna de las dos cosas, que vivas en el barrio.

El plan detallado (decisiones de arquitectura, fases y criterios de aceptación) vive en el monorepo
`Protocolo_Raiz`: `docs/PLAN_CLAUDE_CODE_SOW.md`, sección **WP7**. El sucesor de fondo sigue siendo
la custodia comunal (F3), donde la autoridad admin deja de ser una sola clave.

---

## Runbook: rotación de la clave del admin

**Cuándo:** la clave con la que se firma por el admin se ha expuesto (o se sospecha), o toca
cambiarla. **Qué cambia:** solo *quién firma*. La **cuenta admin no cambia** (`deployments.admin`,
`GBLS7PL5…`): los contratos guardan esa `G…` como admin, así que no se tocan contratos,
`deployments.json` ni la app. Se cambian los firmantes de la cuenta (operación clásica
`set_options`) y el secret del relayer.

El orden es lo que la hace segura: **primero** se añade la clave nueva y se comprueba que el
relayer firma con ella; **solo después** se retira la vieja. En ningún momento la cuenta se queda
sin un firmante válido. Con Stellar CLI (≥ 23):

```bash
NETWORK=testnet
ADMIN=$(jq -r .admin config/deployments.testnet.json)   # la CUENTA admin → GBLS7PL5… (no cambia)
ACTUAL=raiz-admin           # identidad que firma por la cuenta ANTES de rotar (el 2026-10-04, la maestra)
NUEVO=raiz-admin-signer     # identidad nueva (en la siguiente rotación: ACTUAL=raiz-admin-signer y NUEVO=otro nombre)

# (a) Generar la clave nueva. No hace falta fondearla: es un firmante, no una cuenta.
stellar keys generate "$NUEVO"
NUEVO_G=$(stellar keys address "$NUEVO")

# (b) Añadirla como firmante de la cuenta admin, con peso 1. Firma la clave ACTUAL.
stellar tx new set-options --source-account "$ADMIN" --sign-with-key "$ACTUAL" --network "$NETWORK" \
  --signer "$NUEVO_G" --signer-weight 1

# (c) Desplegar el relayer con RELAYER_ADMIN_SECRET = la clave nueva y comprobar que firma.
#     El secret entra por stdin (no queda en la línea de comandos); Fly reinicia la máquina.
#     OJO si aún corre una versión < 0.2.0: despliega ANTES la 0.2.0 (ver notas).
printf 'RELAYER_ADMIN_SECRET=%s\n' "$(stellar keys show "$NUEVO")" | fly secrets import -a raiz-relayer
curl -s https://raiz-relayer.fly.dev/v1/health | jq '{version, admin, signer, signerAuthorized}'
#   → admin = $ADMIN (igual que antes), signer = $NUEVO_G, signerAuthorized = true
#     (si `signer` aún es el anterior, la máquina no ha terminado de reiniciar: repite el curl)
#   + un faucet REAL (POST /v1/faucet a una G… con trustline): el txHash debe aplicarse.

# (d) SOLO ENTONCES retirar la clave vieja. La transacción la firma la clave NUEVA: si no
#     pudiera firmar por la cuenta, falla y nada cambia; así es imposible bloquear la cuenta.
#     · La vieja es la clave MAESTRA (caso del 2026-10-04): peso 0 y umbrales 1/1/1.
stellar tx new set-options --source-account "$ADMIN" --sign-with-key "$NUEVO" --network "$NETWORK" \
  --master-weight 0 --low-threshold 1 --med-threshold 1 --high-threshold 1
#     · La vieja es OTRO firmante (rotaciones posteriores; la maestra ya está en 0): quitarlo.
#       stellar tx new set-options --source-account "$ADMIN" --sign-with-key "$NUEVO" --network "$NETWORK" \
#         --signer "$(stellar keys address "$ACTUAL")" --signer-weight 0

# (e) Verificar en Horizon los firmantes y los umbrales, y que el relayer sigue autorizado.
curl -s "https://horizon-testnet.stellar.org/accounts/$ADMIN" | jq '{thresholds, signers}'
curl -s https://raiz-relayer.fly.dev/v1/health | jq '{signer, signerAuthorized}'   # true (cache 10 s)
```

Resultado esperado de (e) tras la rotación del 2026-10-04 (Horizon lista la clave maestra aunque
tenga peso 0):

```jsonc
{ "thresholds": { "low_threshold": 1, "med_threshold": 1, "high_threshold": 1 },
  "signers": [ { "weight": 1, "key": "GB42NCO6…", "type": "ed25519_public_key" },     // firmante del relayer
               { "weight": 0, "key": "GBLS7PL5…", "type": "ed25519_public_key" } ] }  // maestra, deshabilitada
```

Lo que se ejecutó ese día, con horas y hashes:
[`docs/evidencia/rotacion_clave_2026-10-04.md`](docs/evidencia/rotacion_clave_2026-10-04.md).

Notas:

- **(b) siempre con `--source-account "$ADMIN"`.** La transacción sale de la *cuenta* y la firma la
  identidad actual. Solo cuando esa identidad es la clave maestra (como el 2026-10-04) vale el
  atajo `--source-account "$ACTUAL"`, porque su dirección *es* la cuenta. Con un firmante, ese atajo
  apuntaría a la dirección del firmante, que no es la cuenta admin.
- **(c) partiendo de un relayer 0.1.0:** esa versión exigía que el secret derivara a
  `deployments.admin` y **no arranca** con la clave de un firmante, así que no cambies el secret con
  ella en marcha. Deja el secret preparado sin reiniciar (`… | fly secrets import --stage -a raiz-relayer`)
  y despliega la 0.2.0 (`fly deploy --ha=false`), que arranca ya con la clave nueva: así se hizo el
  2026-10-04. Con una 0.2.0 o posterior ya en marcha basta el cambio de secret de arriba.
- **Si (c) falla** (`signerAuthorized` no es `true`, o la máquina no arranca: `fly logs` trae una
  línea `fatal` con la cuenta, el firmante y el motivo), vuelve a poner el secret anterior: hasta
  (d) la clave vieja sigue siendo válida y no se ha perdido nada.
- **Pesos y umbrales en (d):** el firmante nuevo debe pesar al menos tanto como el umbral más alto
  que fijes (aquí 1 ≥ 1/1/1). Un umbral por encima del peso total de los firmantes sí bloquearía la
  cuenta, y eso ya no lo impide firmar con la clave nueva.
- **Si se hace (d) sin (c)** (el relayer sigue con la clave vieja): los POST responden
  `502 UNAUTHORIZED_ADMIN` y `/v1/health` pasa a `signerAuthorized: false`. Se arregla con (c).
- **Fuera de este repo:** todo lo que firmaba con la identidad vieja deja de valer. En el monorepo,
  los comandos con `--source raiz-admin` pasan a
  `--source-account "$ADMIN" --sign-with-key raiz-admin-signer`.
- El secret viejo se da por quemado: bórralo de donde estuviera (`fly secrets`, `.env`, gestores) y
  no lo reutilices.

---

## Runbook: restaurar y extender el TTL de la demo

El estado de los contratos caduca: cada entrada (la instancia de un contrato, su Wasm, un comercio,
una propuesta) tiene un TTL en ledgers y, al agotarse, se archiva. Los contratos v1 no extienden su
propio TTL, así que hay que hacerlo desde fuera. No requiere la clave del admin: `RestoreFootprint`
y `ExtendFootprintTTL` los puede enviar cualquier cuenta.

**Síntomas.** El workflow `sonda` marca `ttl.contratos` (aviso por debajo de 14 días; el job diario
falla por debajo de 7) o `ttl.restauracion` declara entradas por restaurar. En la app, una pantalla
que solo lee pide firmante: una simulación sobre algo archivado deja de ser de solo lectura. El
primer pago tras el archivado paga además la restauración.

**Remedio.** Actions → `ttl-demo` → *Run workflow*. Sin marcar "aplicar" muestra el plan: qué claves
encontró, cuáles están archivadas y cuánto le queda a cada una. Marcándolo, crea una cuenta
desechable, la fondea con friendbot, restaura lo archivado y extiende todo hasta el objetivo (45
días por defecto; el máximo de la red son 180). En local es lo mismo:

```bash
npm run ttl:demo                        # plan, no envía nada
npm run ttl:demo -- --apply --dias 45   # restaura y extiende
```

Las claves no salen de una lista fija: el script simula las lecturas reales de los contratos
(territorios, comercios, propuestas, ejecuciones, premios, posiciones) y cuida las que esas
simulaciones declaran en su huella, más la instancia y el Wasm de cada contrato y los contadores
que solo tocan las escrituras. No enumera las entradas por persona (credencial, voto, puntos): son
pequeñas y se restauran solas cuando su dueña las usa. Es todo o nada: si falla una lectura no
envía nada, al terminar relee todo y sale con código 1 si algo quedó por debajo del objetivo, y
repetirlo no rehace lo ya hecho.

**Cuánto cuesta** (testnet, 8 de diciembre de 2026, [evidencia](docs/evidencia/ttl_demo_2026-12-08.md)):
restaurar 60 entradas y extender 82 a 45 días, 70,78 XLM. Casi todo es el Wasm de los cinco
contratos (72,5 KB): mantenerlo vivo cuesta del orden de 1,5 XLM al día.

---

## Runbook: re-fondear el faucet

**Síntoma:** `POST /v1/faucet` responde `503 FAUCET_EMPTY`, o `GET /v1/health` muestra
`faucet.enabled = false` / `adminUsdcStroops` bajo. El admin (`GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P`)
se ha quedado sin USDC de Blend (issuer `GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56`,
SAC `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU`). El admin **no puede acuñarlo**: hay
que pedirlo al faucet público de Blend (~1 000 USDC por cuenta), que devuelve un XDR ya construido
que se firma con la clave de la cuenta y se envía.

**El faucet de Blend sirve UNA sola vez por cuenta** (verificado el 2026-08-27: para el admin, que ya
reclamó, devuelve un envelope sin operaciones que el CLI rechaza con "failed to decode XDR"). Por eso
el procedimiento es: identidad donante nueva → faucet → pago clásico de 1 000 USDC al admin.
Con Stellar CLI (≥ 23); no hace falta ninguna clave del admin (el donante firma lo suyo):

```bash
NETWORK=testnet
ADMIN=$(jq -r .admin config/deployments.testnet.json)   # la CUENTA admin → GBLS7PL5…
USDC_ISSUER=GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56
DONOR=raiz-faucet-donor-$(date +%s)               # identidad temporal, una por re-fondeo

# 1. Donante nuevo con XLM (friendbot)
stellar keys generate "$DONOR" --fund --network "$NETWORK"
DONOR_ADDR=$(stellar keys address "$DONOR")

# 2. Reclamar el faucet de Blend con el donante (trustlines + ~1 000 USDC)
XDR=$(curl -s "https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com/getAssets?userId=$DONOR_ADDR" | tr -d '"')
[[ "$XDR" == AAAA* && ${#XDR} -gt 500 ]] || { echo "faucet: respuesta inesperada (${#XDR} chars)"; exit 1; }
printf '%s' "$XDR" | stellar tx sign --sign-with-key "$DONOR" --network "$NETWORK"     | stellar tx send --network "$NETWORK"

# 3. Pagar los 1 000 USDC al admin (monto en stroops: 1 000 × 10^7)
stellar tx new payment --source "$DONOR" --network "$NETWORK"     --destination "$ADMIN" --asset "USDC:$USDC_ISSUER" --amount 10000000000
```

Repite con otro donante si hace falta más (objetivo: ≥ 1 000 USDC ≈ 50 faucets de 20). La
respuesta del faucet puede tardar o fallar por rate-limit: reintenta pasados unos segundos.

Verificación:

```bash
curl -s "https://horizon-testnet.stellar.org/accounts/$ADMIN" \
  | jq '.balances[] | select(.asset_code=="USDC" and .asset_issuer=="GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56") | .balance'
curl -s https://raiz-relayer.fly.dev/v1/health | jq .faucet     # enabled=true, adminUsdcStroops actualizado (cache 10 s)
```

Si el admin también anda corto de XLM (fees), `curl -s "https://friendbot.stellar.org/?addr=$ADMIN"`
(friendbot) o cualquier faucet de XLM de testnet.

---

## Runbook: una tarea en revisión

**Síntoma.** `GET /v1/health` muestra `jobs.needsReview` mayor que cero. En el log hay una línea
`error`, `recuperación: no se pudo determinar si la transacción se aplicó…`, con el `txHash` y el
`jobId`. Quien reintenta con la key de esa operación recibe `503 TX_OUTCOME_UNKNOWN`.

**Qué significa.** El relayer firmó y envió un sobre y dejó de poder preguntar por él (estuvo
caído, o el RPC no respondía). Cuando volvió, ni el RPC ni Horizon conservaban ese hash, y la
secuencia de la cuenta admin ya había avanzado. Pudo aplicarse o no. El relayer **no adivina**: esa
operación no se repite sola y su key sigue ocupada. El resto del servicio funciona con normalidad.

```bash
# 1. Ver la tarea: su número, el hash del sobre y su número de secuencia.
node dist/cli.js jobs list --state needs_review
#   #41  needs_review  faucet  2026-12-09T15:04:05.000Z  TX_OUTCOME_UNKNOWN
#       sobre 1: unknown  3f9c…e21a  secuencia 18749219012345

# 2. Comprobar el hash en un explorador que conserve más historia que el RPC.
#    · Aparece y fue exitosa        → se aplicó. Anota su ledger.
#    · Aparece como fallida         → no tuvo efecto (solo pagó la comisión).
#    · No aparece                   → mira el historial de la cuenta admin: si la transacción con
#                                     ese número de secuencia es otra, o el historial se lo salta,
#                                     el sobre no se aplicó y ya no puede hacerlo.

# 3. Cerrar la tarea. Se puede hacer con el relayer encendido.
node dist/cli.js jobs settle 41 --applied --ledger 4365500   # se aplicó
node dist/cli.js jobs settle 41 --not-applied                # no se aplicó, o se aplicó con fallo
```

Con `--applied`, quien reintente con la key recibe el `200` con ese hash y ese ledger, durante 24 h.
Con `--not-applied`, la key queda libre y la operación se puede pedir de nuevo.

Si la tarea era el canje de una invitación (`redeem-invite`), cerrarla cierra también la
invitación, en la misma transacción: con `--applied` queda canjeada con ese hash; con
`--not-applied` vuelve a quedar libre (o revocada, si la revocaron mientras tanto). Mientras la
tarea siga en revisión la invitación sigue reservada y nadie más puede usarla. El cierre queda en
la [auditoría](#auditoría) como `job.settled`.

**Si no puedes comprobarlo, no la cierres.** Mientras siga en revisión la operación no se repite;
cerrarla como «no aplicada» sin saberlo es lo único que puede acabar en una doble ejecución.

---


## Verificación por un revisor

Sin credenciales:

```bash
curl -s https://raiz-relayer.fly.dev/v1/live   | jq .    # { ok: true, uptimeSeconds } — proceso vivo
curl -s https://raiz-relayer.fly.dev/v1/health | jq .
```

`/v1/health` debe devolver `ok: true`, `network: "testnet"`, `admin: "GBLS7PL5…"` (la cuenta),
`signer: "GB42NCO6…"` con `signerAuthorized: true` (la clave con la que firma el relayer, autorizada
en esa cuenta) y los contratos iguales a `config/deployments.testnet.json` (= `deployments.json` del
monorepo). Que `signer` es un firmante de la cuenta y que la clave maestra tiene peso 0 se comprueba
sin fiarse del relayer:

```bash
curl -s https://horizon-testnet.stellar.org/accounts/GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P \
  | jq '{thresholds, signers}'
```

Los `POST` tampoco piden credenciales (consumen cupo real): cada uno devuelve un `txHash`, que se
comprueba on-chain en Stellar Expert:

```
https://stellar.expert/explorer/testnet/tx/<txHash>
```

Allí se ve la cuenta origen (`GBLS7PL5…`, el admin), quién firmó (el firmante del relayer,
`GB42NCO6…`; en las transacciones anteriores al 2026-10-04, la clave maestra de la propia cuenta),
la operación (`invokeHostFunction` o `payment`) y el contrato invocado. Los hashes de la sesión de
evidencia están archivados en el monorepo, `docs/evidencia_sow/d1/`.

Verificación de "cero secretos" en el APK release (comando literal del plan del SOW):

```bash
apktool d app-release.apk && grep -rE "S[A-Z0-9]{55}" app-release/   # → 0 matches
grep -r "GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P" app-release/  # solo en assets/deployments.json
```

Y en este repo: `git grep -E "S[A-Z0-9]{55}"` → 0 resultados.

---

## Notas de versión

- **En `main`, hacia la 0.4.0 — estado durable.** Capa de SQLite (`node:sqlite`, WAL,
  `synchronous=FULL`), migraciones versionadas con checksum, y los comandos `raiz-relayer migrate`,
  `backup` y `restore`. El servidor exige una base migrada al arrancar (`DATABASE_PATH`,
  `MIGRATE_ON_START`). Ver [Base de datos](#base-de-datos-sqlite). También: Node 24, licencia
  Apache-2.0 y acciones de CI fijadas por SHA.
  **Cupos durables y privacidad de la IP:** los cupos por address, por IP y globales se guardan en
  la base y sobreviven a un reinicio; la IP no se guarda ni se escribe en un log (va su seudónimo
  del día); el origen de la IP es configuración explícita (`CLIENT_IP_SOURCE`, `CLIENT_IP_HEADER`,
  `TRUSTED_PROXY_CIDRS`) y **por defecto es la conexión**: detrás de un proxy hay que declararlo.
  En los logs, `req` ya no trae `url`, `host`, `remoteAddress` ni `remotePort`: trae `method`,
  `route` y `client`. Ver [La IP del cliente](#la-ip-del-cliente).
  **Diario de tareas e idempotencia durable:** cada operación aceptada y cada sobre firmado se
  escriben en la base antes de salir; un reintento con la misma `idempotency-key` devuelve lo que
  pasó en la cadena también después de un reinicio o de un `SIGKILL`, y nunca se firma un segundo
  sobre mientras el primero pueda aplicarse. `IDEMPOTENCY_TTL_MS` pasa de 10 min a **24 h**,
  contadas desde que la tarea termina. Códigos nuevos: `503 TX_EXPIRED` (reintentable),
  `503 TX_OUTCOME_UNKNOWN` (no reintentable) y `RELAYER_RESTARTED`. `/v1/health` añade `jobs`. El
  envío deja de usar `getLatestLedger`. Comandos `raiz-relayer jobs list` y `jobs settle`. Ver
  [Diario de tareas](#diario-de-tareas). **Cambia para la app:** tras un `TX_TIMEOUT` con hash,
  reintentar con la misma key ya no devuelve siempre el mismo error: devuelve el resultado en
  cuanto la red lo tiene. Compatible con los APK publicados (un código que no conocen lo muestran
  con el mensaje del servidor).
  **Invitaciones y autoridad del operador:** la credencial de residente solo se emite al canjear un
  código de invitación (`POST /v1/invites/redeem`); los códigos los emite el operador desde su
  máquina, firmando con una llave de la que el relayer solo tiene la parte pública
  (`OPERATOR_KEYS`, rutas `/v1/operator/*`), y de cada código se guarda solo el hash. Registro de
  auditoría de solo inserción y encadenado, con su punto de control en `/v1/health`. Comandos
  `raiz-relayer invites keygen|issue|list|revoke` y `audit verify|tail`; `jobs settle` deja evento
  de auditoría y cierra la invitación de un canje en revisión. Migración 0002. Códigos nuevos:
  `INVITE_*` y `401 OPERATOR_UNAUTHORIZED`. Variables nuevas: `OPERATOR_KEYS` y
  `REDEEM_FAILURES_PER_IP_PER_HOUR`; `MINT_PER_IP_DAILY` deja de existir (si sigue definida se
  ignora, con un `warn`) y `limits.mintPerIpDaily` sale de `/v1/health`. Ver
  [Invitaciones](#invitaciones). **Cambia para la app:** `POST /v1/mint-resident` responde siempre
  `403 INVITE_REQUIRED`. La app 0.4.0 ya publicada muestra el mensaje del servidor, que explica
  que hace falta un código y una versión nueva; hasta que esa versión exista, desde la app no se
  puede obtener la credencial. El resto de endpoints no cambia.
  **Índice de eventos:** el relayer copia a su base los eventos `payment` del Pool y `execution` del
  Treasury a medida que ocurren, cada uno una sola vez, y los sirve en `GET /v1/events` con los
  tramos en los que puede faltar algo (`complete`, `gaps`). De un pago no se guarda quién pagó.
  Migración 0003. Variables nuevas: `EVENT_INDEX_ENABLED`, `EVENT_INDEX_POLL_MS` y
  `EVENT_INDEX_START_LEDGER`. `/v1/health` añade `events`. Con una base nueva el índice empieza una
  semana atrás, que es lo que conserva el RPC: lo anterior no entra. Ver
  [Índice de eventos](#índice-de-eventos). **No cambia nada para la app.**
  **Despliegue de referencia:** `compose.yaml` (servicio `migrate` de una pasada y servicio
  `relayer`, volumen con nombre, puerto solo en `127.0.0.1`, raíz de solo lectura, sin capacidades),
  y tres workflows: `compose-boot` lo levanta contra testnet en cada push, sin secretos;
  `testnet-e2e` hace un canje real con el firmante de la demo, en un entorno protegido; `release`
  publica la imagen en GHCR al etiquetar, con procedencia, SBOM y atestación. En la imagen: `npm ci
  --ignore-scripts`, etiquetas OCI (fuente, revisión, versión y licencia), la licencia dentro, y el
  código con dueño root (el usuario `node` solo puede escribir en `/data`). Ver
  [Docker Compose](#docker-compose-el-despliegue-de-referencia) y
  [Tests del despliegue](#tests-del-despliegue). **No cambia nada para la app.**
- **0.3.1 — Protocolo 30: `/v1/health` vuelve a responder.** Desde que testnet pasó al Protocolo 30,
  `/v1/health` devolvía `503 RPC_UNREACHABLE` con el RPC sano: llamaba a `getLatestLedger`, y el SDK
  17.0.1 no sabe decodificar la cabecera de un ledger de Protocolo 30
  ([incidente](docs/evidencia/incidente_health_protocolo30.md)). Tres cambios: `@stellar/stellar-sdk`
  17.5.0, que sí la decodifica; el health lee la red con `getHealth` + `getNetwork` (JSON plano), de
  modo que ya no depende de decodificar XDR; y el fallo se clasifica en `details.reason`. Además:
  `protocolVerified` en la respuesta, error `500 INTERNAL` si `RPC_URL` es de otra red, la
  [sonda](#tests) sin secretos contra testnet (en cada PR y a diario) y el resto de dependencias al
  día dentro de su rango (`npm audit`: 0 avisos; antes 14). Sin cambios en los `POST`, en las
  variables ni en los secrets. Compatible con los APK publicados: solo se añaden campos.
- **0.3.0 — sin API key, cupos por IP.** Se elimina la API key estática de aplicación
  (`RELAYER_APP_KEY`, cabecera `x-raiz-app-key`) y, con ella, el error `401 UNAUTHORIZED_APP`: el
  relayer es un servicio público de testnet acotado por cupos del servidor
  ([por qué](#por-qué-se-quitó-la-api-key)). A cambio, cupos diarios **por IP** en los `POST`
  (faucet 10, registro 10, mint 10, vault 20; variables `*_PER_IP_DAILY`), visibles en `limits` de
  `/v1/health`. Compatible con los APK ya publicados: la cabecera se ignora y `RELAYER_APP_KEY`, si
  sigue definida, también (con un `warn` al arrancar). Cuerpos, respuestas y códigos de los `POST`
  no cambian; solo el nombre del cupo en los `429` diarios (`details.limit` y mensaje), que ahora
  dice `global` o `de esta red/IP`.
- **0.2.0 — rotación de clave.** La clave que firma puede ser un firmante de la cuenta admin, no
  solo su clave maestra (verificación on-chain al arrancar; `signer` y `signerAuthorized` en
  `/v1/health`).

---

## Relación con el SOW y la sesión B

- **D1 "Admin Relayer"** (SOW Instaward, WP1): este repo es el servicio. La aceptación de D1
  exige además que la app llame al relayer y que el APK no contenga secretos — eso es la
  **sesión B** (migración de la app Android). Las notas para esa migración (mapeo de códigos a
  `RaizErrorCode`, timeouts, idempotencia, health como feature-flag, faucet a G… vs C…, vault)
  están en [`docs/SESION_B_APP.md`](docs/SESION_B_APP.md).
- Decisiones de arquitectura: `Protocolo_Raiz/docs/PLAN_CLAUDE_CODE_SOW.md` (WP1). Los endpoints
  `vault/*` son una extensión fuera del SOW, apagable con `VAULT_ENDPOINTS_ENABLED=false`.
- Notas del SDK 17 (API XDR distinta a la de versiones anteriores): [`docs/SDK17_XDR.md`](docs/SDK17_XDR.md).

## Licencia

Apache 2.0 — ver [`LICENSE`](LICENSE) y [`NOTICE`](NOTICE). Las versiones 0.3.1 y anteriores se publicaron bajo MIT.

Cómo contribuir: [`CONTRIBUTING.md`](CONTRIBUTING.md). Cómo reportar una vulnerabilidad: [`SECURITY.md`](SECURITY.md).
