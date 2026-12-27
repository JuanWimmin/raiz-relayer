# raiz-relayer — Admin Relayer de RAÍZ (Stellar testnet)

Servicio HTTP open-source que **firma server-side los flujos admin** de
[RAÍZ](https://github.com/JuanWimmin) — registro de comercios, soulbound de residentes, faucet de
USDC y movimientos del vault — para que el **APK release ya no lleve la clave admin**.

Es el entregable **D1 "Admin Relayer"** del SOW con Instaward. Solo funciona contra **testnet** y
se niega a arrancar con cualquier otra red.

Desde la 0.5.0 habla también con los **contratos v2** de Protocolo RAÍZ: el
[archivo de despliegue](docs/deployment.md#el-archivo-de-despliegue-deployments_file) dice con
cuáles (esquema 1, v1; esquema 2, v2). Las dos versiones conviven hasta el 22-ene-2027: la app de
Fly `raiz-relayer`, con la 0.3.1, sigue sirviendo a v1 y a la app 0.4.0, y el relayer de v2 va en
otra, [`raiz-relayer-v2`](docs/deployment.md#el-relayer-de-v2-en-flyio-la-app-raiz-relayer-v2).

Desde la 0.6.0 lleva la parte del servidor del
[**pago diferido**](https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md),
que deja pagarle a un comercio sin señal: [firma los
recibos](docs/api.md#post-v1pocketsidreceipts--los-recibos-de-un-bolsillo-esquema-2) de un bolsillo y
[cobra sus sobres](docs/api.md#post-v1envelopes--cobrar-un-sobre-esquema-2).

Es un **servicio público de testnet**, como friendbot: la app no manda credenciales (desde la 0.3.0
no hay API key) y lo que acota el abuso son **cupos del lado del servidor** (ver
[Límites y cupos](docs/api.md#límites-y-cupos)). La excepción, desde la 0.4.0, es la credencial de residente:
solo se emite al canjear un **código de invitación**, y los códigos los emite el operador con una
llave propia (ver [Invitaciones](docs/operations.md#invitaciones)).

> **Sucesor previsto:** este relayer es un puente pragmático. En la fase **F3 (custodia comunal)**
> del roadmap la autoridad admin pasa a un esquema multisig/comunitario y este servicio deja de ser
> necesario. Nada de lo que hay aquí pretende ser seguridad de mainnet (ver
> [Modelo de amenazas](docs/threat-model.md) y
> [Camino a mainnet](docs/threat-model.md#camino-a-mainnet-autenticación-por-wallet)).

## Límites

- Solo testnet, sin auditoría de seguridad, no apto para dinero real.
- `node:sqlite` está en "release candidate" en Node 24.
- Una sola instancia por cuenta firmante. Dos instancias con volúmenes distintos no se ven entre sí.
- El código de invitación es al portador y no prueba control de la dirección.
- La IP se seudonimiza, no se anonimiza.
- El índice de eventos puede tener huecos si el relayer estuvo caído más que la retención del RPC; se reportan.
- No se afirma reproducibilidad bit a bit de la imagen.
- Los tests de v2 y del pago diferido corren contra una red de mentira que conoce las reglas de los
  contratos. Qué se ha probado en testnet lo dicen las [notas de cada versión](#notas-de-versión).

Qué quiere decir cada uno, qué más no impide este servicio y qué sí promete, con el test que lo
respalda: [modelo de amenazas](docs/threat-model.md).

## Documentación

| Documento | Qué trae |
|---|---|
| [`docs/api.md`](docs/api.md) | La API HTTP: rutas, errores, idempotencia, límites y cupos |
| [`docs/deployment.md`](docs/deployment.md) | El despliegue de referencia con Docker Compose: variables, puertos, volúmenes, secretos, migración, respaldo y restauración, actualización, llaves del operador y notas de Fly |
| [`docs/operations.md`](docs/operations.md) | Operar el relayer: diario de tareas, invitaciones, auditoría, índice de eventos y los runbooks |
| [`docs/threat-model.md`](docs/threat-model.md) | Qué promete y qué no: las afirmaciones, cada una con su identificador y los tests que la respaldan |
| [`docs/data-inventory.md`](docs/data-inventory.md) | Qué datos guarda, dónde y cuánto tiempo; qué se escribe en los logs |
| [`docs/invite-code.md`](docs/invite-code.md) | El formato del código de invitación, con sus vectores |
| [`docs/attestation.md`](docs/attestation.md) | El verificador de atestaciones del pago diferido: la orden `attest verify`, su informe y sus vectores |
| [`docs/build.md`](docs/build.md) | Comprobar una versión: el tag firmado, la imagen y su atestación; reconstruir desde el tag |
| [`docs/SESION_B_APP.md`](docs/SESION_B_APP.md) | Notas para quien integra la app Android |
| [`SECURITY.md`](SECURITY.md) | Cómo reportar una vulnerabilidad |

## Por qué existe

Hasta la v0.1 de la app, los flujos que exigen `admin.require_auth()` en los contratos
(`Pool.register_merchant`, `Governance.mint_resident`, el faucet de USDC y
`Pool.deposit_idle_to_vault / redeem_from_vault`) se firmaban **dentro del APK** con
`DEMO_ADMIN_SECRET`. Cualquiera que descompilara el APK obtenía la clave admin del protocolo.

Con el relayer:

- la clave que firma vive **solo** en la variable de entorno `RELAYER_SIGNER_SECRET` del servidor (hasta la 0.4.0, `RELAYER_ADMIN_SECRET`, que sigue valiendo);
- la app llama a un endpoint JSON, sin ninguna credencial, y recibe el `txHash`;
- el APK release se verifica sin secretos (`grep -rE "S[A-Z0-9]{55}"` = 0).

**Cuenta admin ≠ clave que firma.** La *cuenta* admin es la `G…` de `deployments.admin`
(`GBLS7PL5…`): los contratos la guardan como admin, es el origen de todas las transacciones y no
cambia. La *clave* con la que firma el relayer puede ser la maestra de esa cuenta o un firmante
autorizado de ella. Desde la [rotación del 2026-10-04](docs/operations.md#runbook-rotación-de-la-clave-del-admin) es un
firmante (`GB42NCO6…`): la maestra —la que viajó en el APK 0.1.0— tiene peso 0 y ya no firma nada.

## Arquitectura en 10 líneas

1. **Node 24 + TypeScript ESM**, **Fastify 5**, **`@stellar/stellar-sdk` 17** (≥ 17.3 para el Protocolo 30; RPC + Horizon), zod, pino.
2. **Público, salvo el operador**: `GET /v1/live`, `GET /v1/health`, `GET /v1/events`, `GET /v1/metrics/contribution` y los `POST` de la app no piden credenciales (desde la 0.3.0 no hay API key); el abuso se acota con los cupos del punto 4. Las rutas `/v1/operator/*` —emitir, consultar y revocar [invitaciones](docs/operations.md#invitaciones) y, con un despliegue de esquema 2, [dar de alta territorios](docs/operations.md#dar-de-alta-un-territorio-v2) y [revocar credenciales](docs/operations.md#revocar-una-credencial-v2)— van firmadas con una llave del operador, de la que el relayer solo tiene la parte pública; cada grupo de rutas acepta solo las llaves de [su propósito](docs/operations.md#llaves-del-operador-y-sus-propósitos).
3. Validación zod estricta de bodies (≤ 8 KB; los recibos del pago diferido, 192 KB) → **preflights** (existencia de cuenta/contrato, trustline, `get_merchant`, balance del admin).
4. **Cupos durables** (tabla `quota_windows` de SQLite): por IP y día en faucet, registro y vault; por IP y hora para los canjes de invitación rechazados; por address (faucet 1/10 min) y diarios UTC globales por endpoint; sobreviven a un reinicio. El limitador por IP y minuto (60/min) sigue en memoria. La IP [no se guarda ni se escribe en un log](docs/data-inventory.md#la-ip-del-cliente): la clave es su seudónimo del día.
5. **Cola serializada** (`SerialQueue`): una transacción a la vez porque hay **una** cuenta admin = **un** sequence number.
6. Pipeline único `submit()`: simulate → assemble → sign → send → poll, con deadline de 70 s (y 15 s por request al RPC) y reintentos ante propagación RPC. **Política anti doble gasto:** cada sobre firmado se escribe en el [diario de tareas](docs/operations.md#diario-de-tareas) antes de enviarse, y mientras no se sepa qué pasó con él no se firma ningún otro. Como mucho hay un segundo sobre por tarea, y solo si consta que el primero no se aplicó: la red lo rechazó al recibirlo o lo cerró en un ledger con fallo.
7. **Allowlist de 6 contratos** (`pool, governance, treasury, rewards, yield_adapter, usdc_sac` de `config/deployments.testnet.json`), y `pocket` si está configurado; cualquier otro `contractId` se rechaza.
8. Errores de contrato **atribuidos al contrato que falló** (eventos de diagnóstico), porque los códigos numéricos colisionan entre Pool, Governance, adapter y SAC. Con un despliegue de esquema 2, el nombre de cada número sale de la [tabla de errores de los contratos de v2](docs/api.md#errores-de-los-contratos-de-v2) (`config/vectors/errors.json`), según el contrato que lo devolvió.
9. `idempotency-key` opcional y **durable**: cada operación aceptada es una tarea del [diario](docs/operations.md#diario-de-tareas), en la base de datos. Reintentar con la misma key devuelve lo que pasó en la cadena —también después de un reinicio o de matar el proceso— durante 24 h desde que la tarea terminó; las peticiones concurrentes comparten la promesa. Con un sobre en vuelo la respuesta es `TX_TIMEOUT` con su `txHash` y **no se re-firma**.
10. Logs pino [sin datos de quien llama](docs/data-inventory.md#qué-se-escribe-en-los-logs): de una petición, el método, la ruta registrada y el seudónimo de la IP; nunca la IP, la URL, las cabeceras ni el cuerpo. Con `redact` para cualquier campo que huela a secreto.

## Endpoints

Base `/v1`, todo en JSON. Ninguna ruta de la app pide credenciales; las del operador van firmadas.

| Ruta | Quién la llama | Qué hace |
|---|---|---|
| `GET /v1/live` | cualquiera | Dice que el proceso está vivo. No toca la red |
| `GET /v1/health` | la app y quien opera | Estado: red, cuenta y firmante, contratos, cupos, cola, invitaciones, auditoría e índice de eventos |
| `GET /v1/events` | cualquiera | Los pagos y las ejecuciones que el relayer ha indexado, con los tramos en los que puede faltar algo |
| `GET /v1/metrics/contribution` | cualquiera (el panel de la métrica) | La métrica del aporte en un tramo de ledgers, con sus dos conteos y si el índice lo cubre entero. Solo con un despliegue v2 |
| `POST /v1/register-merchant` | la app | Registra un comercio en un barrio (`Pool.register_merchant`). Con un despliegue de esquema 2, en un territorio, con coordenadas en milésimas y un consentimiento de la lista `CONSENT_HASHES` |
| `POST /v1/invites/redeem` | la app | Canjea un código de invitación por la credencial de residente (`Governance.mint_resident`; con un despliegue de esquema 2, `Governance.issue_credential`) |
| `POST /v1/mint-resident` | nadie | Retirado: responde siempre `403 INVITE_REQUIRED` |
| `POST /v1/faucet` | la app | Envía 20 unidades del activo del faucet (con el esquema 1, el USDC de Blend en testnet) a una cuenta |
| `POST /v1/pockets/:id/receipts` | la app | Comprueba la atestación de las llaves de un bolsillo y firma sus recibos, para el pago diferido. Solo con un despliegue de esquema 2 que tenga `pocket` y la clave de los recibos |
| `POST /v1/envelopes` | quien tenga un sobre que cobrar: la app del comercio, u otra | Cobra un sobre del pago diferido (`pocket.redeem`) y paga la comisión. Solo con un despliegue de esquema 2 que tenga `pocket`. También se cobra sin relayer, [desde una terminal](docs/operations.md#cobrar-un-sobre-desde-una-terminal) |
| `POST /v1/vault/deposit` y `POST /v1/vault/redeem` | la app | Mueven el fondo ocioso de un barrio entre líquido y Blend |
| `POST /v1/operator/invites`, `GET /v1/operator/invites` y `POST /v1/operator/invites/revoke` | el operador, con su llave `invites` | Emiten, consultan y revocan invitaciones |
| `POST /v1/operator/territories` | el operador, con su llave `registry` | Da de alta un territorio en el Pool de v2 (`Pool.register_territory`). Solo con un despliegue de esquema 2 |
| `POST /v1/operator/merchants/deregister` | el operador, con su llave `registry` | Da de baja un comercio del Pool de v2 (`Pool.deregister_merchant`). Solo con un despliegue de esquema 2. La baja que pide el propio comercio la firma su billetera en la app y no pasa por el relayer |
| `POST /v1/operator/credentials/revoke` | el operador, con su llave `credentials` | Revoca la credencial de residente de una dirección (`Governance.revoke_credential`). Solo con un despliegue de esquema 2 |

Cuerpos, respuestas, códigos de error, idempotencia y cupos: [`docs/api.md`](docs/api.md).

## Puesta en marcha

El despliegue de referencia es Docker Compose en una sola máquina, con la base en un volumen:

```bash
cp .env.example .env    # y dentro: RELAYER_SIGNER_SECRET, OPERATOR_KEYS y RELAYER_IMAGE
docker compose up -d
curl -s http://127.0.0.1:8080/v1/health | jq .
```

`RELAYER_IMAGE` es la imagen de la versión, por su digest: está en el Release
(`image-digest.txt`). Todo lo demás —qué hace cada servicio, variables, respaldo, actualización—
está en [`docs/deployment.md`](docs/deployment.md), y cómo comprobar que esa imagen salió de este
repositorio, en [`docs/build.md`](docs/build.md).

## Setup local

Requisitos: Node **24** (la versión exacta está en `.nvmrc`), npm, [Stellar CLI](https://developers.stellar.org/docs/tools/cli)
con la identidad `raiz-admin-signer`: la clave del firmante vigente de la cuenta admin. La cuenta
sigue siendo la de `deployments.admin` (`GBLS7PL5…`); la identidad `raiz-admin` del monorepo es su
clave **maestra**, que desde la rotación tiene peso 0 y ya no sirve para firmar.

```bash
git clone https://github.com/JuanWimmin/raiz-relayer && cd raiz-relayer
npm ci
cp .env.example .env       # `npm run dev` lo lee; lo que ya esté en el entorno manda
# El secret, desde la CLI (no lo pegues a mano en .env):
export RELAYER_SIGNER_SECRET=$(stellar keys show raiz-admin-signer)
npm run cli -- migrate     # crea ./data/relayer.db; sin esto el servidor no arranca
npm run dev                # tsx watch, con las variables de .env
curl -s http://localhost:8080/v1/health | jq .      # signerAuthorized: true
```

Prueba de humo de todos los endpoints contra un relayer vivo (no necesita ninguna credencial):

```bash
./scripts/smoke.sh                                            # local
RELAYER_URL=https://raiz-relayer.fly.dev ./scripts/smoke.sh   # desplegado
```

Con los valores de ejemplo no se firma nada, pero cada pasada gasta algo de cupo, el de tu IP y el
global: 1 de registro (se rechaza al simular; ver
[Límites y cupos](docs/api.md#límites-y-cupos)) y uno de los diez canjes rechazados por hora de tu IP. Las dos
llamadas a la bóveda responden `404` sin gastar nada, porque desde la 0.5.0 está apagada por
defecto; con `VAULT_ENDPOINTS_ENABLED=true` se rechazan al simular y gastan 2 de su cupo. No
emite ni canjea invitaciones de verdad: para eso hace falta una llave de operador.

## Tests

```bash
npm run typecheck   # tsc sobre src/ y test/
npm test            # vitest: cupos (memoria y SQLite), seudónimo y origen de la IP, logs, cola, idempotencia, diario de tareas (matriz de caídas y SIGKILL real), invitaciones, índice de eventos (RPC falso y SIGKILL real), firma del operador, auditoría, encode ScVal, errores, firmante (Horizon falso), submit (RPC falso), rutas (fastify.inject), atestación de llaves de Android (cadenas de teléfonos reales), recibos del pago diferido, base de datos y CLI
npm run test:ci     # lo mismo con cobertura (umbral del 90 % en src/db, src/journal, src/invites, src/operator, src/audit, src/attest, src/pockets y src/events) y reporte JUnit en reports/junit.xml; es lo que corre CI
```

Los tests que respaldan una afirmación del modelo de amenazas llevan su identificador en el nombre,
por ejemplo `[TM-DUR-04]`. Los de la base de datos trabajan sobre archivos reales en una carpeta
temporal, con los mismos ajustes que producción; algunos lanzan un segundo proceso de Node para
comprobar el comportamiento entre procesos (base en uso, `SIGKILL`) y cinco arrancan el servidor de
verdad. Ninguno usa la red.

Los de la atestación (`test/attest/`) verifican cadenas de certificados que dieron teléfonos reales,
copiadas del [verificador de Google](https://github.com/android/keyattestation), y comprueban que en
ellas se lee lo mismo que lee él. Los casos que ningún teléfono da (una firma mala, un certificado
revocado, una cadena alargada) se fabrican al momento con una raíz de prueba. La fecha y la lista de
revocación las pone cada test.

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
no tiene la forma esperada no se guarda. Los decodificadores de v1 se prueban contra tres eventos reales
de testnet (`test/fixtures/events-v1.json`), y los de v2, contra los vectores de los contratos
(`test/fixtures/vectors/`, copias byte a byte comprobadas con su SHA-256). Tres tests más corren el indexador en **otro proceso**
y lo matan con `SIGKILL`: uno en un momento al azar y dos dentro de la transacción que confirma una
página, con los eventos escritos y el cursor todavía sin mover. Al reabrir la base no falta ni
sobra ningún evento.

El test de respaldo y restauración parte de una instantánea versionada,
`test/fixtures/relayer-v1.snapshot.db`, con su `.sha256`. Su receta está en
`test/helpers/fixture.ts` y se regenera con `npm run fixture -- --force`; un test comprueba que el
archivo versionado contiene exactamente lo que produce la receta.

Integración real contra testnet (firma transacciones de verdad y consume cupos):

```bash
export RELAYER_SIGNER_SECRET=$(stellar keys show raiz-admin-signer)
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
npm run sonda                        # testnet, v1 y v2; RPC_URL / HORIZON_URL opcionales
SONDA_OUT=sonda.json npm run sonda   # además deja el resultado en JSON
SONDA_ESQUEMA=1 npm run sonda        # solo v1 (con 2, solo v2)
SONDA_V2_DEPLOYMENTS_FILE=/ruta/deployments.json npm run sonda   # v2 con otro archivo
```

**Vigila los dos despliegues mientras conviven** (hasta el 22-ene-2027): cada paso corre con el de
v1 (esquema 1, `config/deployments.testnet.json`, del que depende la demo pública) y con el de v2
(esquema 2, `config/deployments.v2.testnet.json`). El de v2 es la copia literal del que escribe el
workflow `deploy-testnet` del monorepo; si el archivo no está, la parte de v2 se salta, lo dice y no
falla. Una ruta pedida con `SONDA_V2_DEPLOYMENTS_FILE` que no existe, en cambio, falla.

Responde a lo que los tests unitarios no pueden ver —¿esta versión, con el SDK del lockfile,
entiende la red de hoy?— ejecutando los caminos del servicio: `getHealth` y `getNetwork`,
`networkInfo()`, `getLatestLedger()` decodificando el ledger (el canario del XDR), `GET /v1/health`
con la app real en memoria y un firmante desechable (por eso ahí sale `signerAuthorized: false`),
`Pool.get_merchant` por simulación (`MerchantNotFound` es el #4 en v1 y el #104 en v2), la lectura
previa del canje de una invitación con el mismo método del servicio que usa la ruta, parado antes de
la cola (en v1, `Governance.mint_resident`; en v2, `Pool.get_territory` y después
`Governance.issue_credential`), para una dirección nueva y para un territorio que no existe (con
`SONDA_RESIDENTE=<dirección>` en v1 o `SONDA_RESIDENTE_V2` en v2, también para una que ya es
residente), y las lecturas con las
que el [diario](docs/operations.md#cómo-se-decide-qué-pasó-con-un-sobre) decide qué pasó con un sobre: `getTransaction` de un hash que la red no conoce (con la hora del
último ledger y la del más antiguo que conserva el RPC), la secuencia de la cuenta firmante y la
búsqueda por hash en Horizon. Después corre el [indexador de eventos](docs/operations.md#índice-de-eventos) de
producción, con las fuentes del esquema (en v2, `payment_v2`, `execution_v2`, `credential_issued` y
`credential_revoked`), contra el `getEvents` de la red, sobre una base en memoria: lee desde lo más antiguo que
conserva el RPC hasta la punta, vuelve a preguntar en la punta, comprueba que un punto de partida
anterior a la retención deja anotado su hueco y, como los contratos pueden no haber emitido
nada esa semana, lee con el decodificador de pagos del esquema los `transfer` del SAC del activo: eventos reales, que tienen
que pasar las comprobaciones de cabecera y quedar anotados como no decodificables. Al final mide —no calcula— el TTL de la instancia y del
código de los cinco contratos del despliegue, con la cadencia real de la red. Sale con código 1 si
alguna comprobación de cualquiera de los dos falla; con `SONDA_TTL_MIN_DIAS=7` también si a alguna
entrada, de v1 o de v2, le quedan menos de 7 días. Cada línea, cada anotación de Actions y el
resumen del job dicen de qué esquema son.

Si el TTL de v1 sale corto o archivado, el remedio es el [runbook de TTL](docs/operations.md#runbook-restaurar-y-extender-el-ttl-de-la-demo)
(`ttl-demo`); para v2, ese mismo runbook dice qué hacer.

En CI es el workflow [`sonda`](.github/workflows/sonda.yml): corre en cada PR, en cada push a
`main` y **a diario**. Testnet estrena cada protocolo semanas antes que mainnet, así que un upgrade
que rompa la decodificación pone ese job en rojo el mismo día. Tras un upgrade de protocolo: si la
sonda pasa, sube `VERIFIED_PROTOCOL`; si falla, actualiza `@stellar/stellar-sdk` y vuelve a correrla.

### Informe de afirmaciones

```bash
npm run test:ci && npm run claims
```

`npm run claims` (`scripts/claims-report.mjs`) cruza las afirmaciones del
[modelo de amenazas](docs/threat-model.md) con el reporte JUnit de los tests y escribe
`reports/claims-report.json`: por cada afirmación, los tests que la citan en su nombre y si
pasaron. Sale con 1 si una afirmación no tiene ningún test que pase, si un test cita una
afirmación que no existe o una etiqueta mal escrita, o si un test etiquetado falla o está saltado.
En CI corre después de los tests, deja su resumen en la página del run y el informe se guarda como
artefacto, junto al JUnit.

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
  las fuentes del índice y el esquema. Por último respalda y restaura con los comandos de
  [`docs/deployment.md`](docs/deployment.md#respaldo-y-restauración), tal cual están escritos ahí,
  y comprueba que la base vuelve a ser la del respaldo: lo de antes sigue, lo que se emitió después
  ya no está y la base que había quedó guardada. Como no usa secretos, corre también en forks.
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
- [`release`](.github/workflows/release.yml), **al empujar un tag `v*`**: comprueba que el tag lo
  firma una llave de [`allowed_signers`](allowed_signers) y que es el de la versión de
  `package.json` (`v0.6.0`, o un ensayo `v0.6.0-rc.1`); corre los tests y el informe de
  afirmaciones de ese commit; publica la imagen en GHCR con procedencia y SBOM y genera su
  atestación; llama a `testnet-e2e` con esa imagen, traída por su digest; y deja un **Release en
  borrador** con el informe, el JUnit, el SBOM, el digest, `compose.yaml`, la evidencia del canje y
  los checksums. Lo publica una persona. No se publica ningún tag `latest`. Cómo se comprueba una
  versión: [`docs/build.md`](docs/build.md).

Lo que hacen los dos primeros está en `scripts/deploy/` y se puede correr fuera de GitHub
(`npm run boot`, `npm run e2e`; cada script dice cómo en su cabecera). `test/deploy/` prueba esos
scripts sin Docker —el canje completo, contra la red de mentira del diario— y fija lo que prometen
`Dockerfile`, `compose.yaml` y los workflows: imagen base por digest, `npm ci --ignore-scripts`,
acciones fijadas por SHA, permisos mínimos y qué workflow ve qué secreto. `test/release/` prueba la
comprobación del tag (`scripts/verify-tag.sh`), con git y firmas SSH de verdad sobre un repositorio
temporal, y la de los adjuntos del Release (`scripts/release-assets.mjs`).

## Operación y runbooks

Llevar el relayer día a día está en [`docs/operations.md`](docs/operations.md). Los
procedimientos, uno por uno:

- [Rotación de la clave del admin](docs/operations.md#runbook-rotación-de-la-clave-del-admin)
- [Restaurar y extender el TTL de la demo](docs/operations.md#runbook-restaurar-y-extender-el-ttl-de-la-demo)
- [Re-fondear el faucet](docs/operations.md#runbook-re-fondear-el-faucet): es el runbook que nombra el error
  `FAUCET_EMPTY`
- [Una tarea en revisión](docs/operations.md#runbook-una-tarea-en-revisión) (`TX_OUTCOME_UNKNOWN`)
- [Si la llave del operador se compromete](docs/operations.md#si-la-llave-del-operador-se-compromete)
- [Conciliar las credenciales (v2)](docs/operations.md#conciliar-las-credenciales-v2) (`audit reconcile`)
- [Respaldo y restauración](docs/deployment.md#respaldo-y-restauración),
  [actualización](docs/deployment.md#actualización) y
  [rotación de la llave del operador](docs/deployment.md#rotación-de-la-llave-del-operador)

## Verificación por un revisor

Una versión publicada —su tag firmado, su imagen y la atestación de esa imagen— se comprueba con
[`docs/build.md`](docs/build.md). Lo que sigue comprueba el servicio que está corriendo, sin
credenciales:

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

## Notas de versión

- **0.6.0 — el pago diferido: recibos, cobro de sobres y verificador de la atestación.**
  **El límite:** solo testnet, sin auditoría de seguridad, no apto para dinero real.
  **Qué es:** con el [pago
  diferido](https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md)
  alguien deja fondos en un bolsillo, un contrato de testnet, y después paga sin señal con un sobre que
  firma su teléfono. El comercio lo cobra cuando vuelve a tener señal. Esta versión trae la parte del
  servidor. Ninguna versión publicada de la app lo usa todavía.
  **Cobrar:** [`POST /v1/envelopes`](docs/api.md#post-v1envelopes--cobrar-un-sobre-esquema-2) comprueba
  un sobre, lo cobra y paga la comisión. El mismo sobre se puede mandar las veces que haga falta: se paga
  una sola vez y la respuesta dice cómo quedó.
  **Recibos:** [`POST
  /v1/pockets/:id/receipts`](docs/api.md#post-v1pocketsidreceipts--los-recibos-de-un-bolsillo-esquema-2)
  comprueba, contra las raíces de Google, que las llaves del bolsillo viven en el hardware de un teléfono
  de verdad, y firma un recibo por cada una. Con él, un comercio sin señal sabe que el bolsillo existe.
  **Sin ningún relayer:** `raiz-relayer redeem` [cobra un sobre desde una
  terminal](docs/operations.md#cobrar-un-sobre-desde-una-terminal), con cualquier cuenta que tenga XLM, y
  `raiz-relayer attest verify` [comprueba la atestación](docs/attestation.md) de unas llaves.
  **Cómo se enciende:** con el esquema 2, `POCKET_DEPLOYMENT_FILE` enciende el cobro, y los recibos piden
  además una clave propia, `RECEIPT_SIGNING_SECRET`. `/v1/health` añade `pocket`, que dice qué contrato
  es y con qué clave se firman los recibos.
  **USDC de prueba:** `raiz-relayer-v2` da 30 por pedido, y no 20, porque un sobre de 26 bloquea 26,52.
  El valor por defecto de `FAUCET_AMOUNT_STROOPS` sigue siendo de 20 USDC.
  **Migración:** trae una, la 0004. Una base ya migrada no la abre la 0.5.0, así que hay que sacar un
  respaldo antes: [De la 0.5.0 a la 0.6.0](docs/deployment.md#de-la-050-a-la-060).
  **Qué se probó en testnet:** el cobro, por la ruta y por la terminal, con una copia de los contratos y
  cuentas desechables: carreras entre dos cuentas, el relayer matado a mitad de un cobro, la cuenta sin
  XLM y un bolsillo vencido. Y el verificador, con [las llaves de tres
  teléfonos](docs/evidencia/attest_2026-12-26/README.md). Los recibos de un bolsillo abierto desde un
  teléfono solo los prueban los tests: los pedirá la app.
  **Qué no cambia:** con el archivo de v1, o sin `POCKET_DEPLOYMENT_FILE`, el relayer hace lo de la 0.5.0.
  `axios` sube a la 1.22.0 por dos avisos de seguridad.
- **0.5.0 — compatible con los contratos v2, y con v1 como en la 0.4.0.**
  **El límite:** solo testnet, sin auditoría de seguridad, no apto para dinero real.
  **Dónde corre y qué se probó:** `https://raiz-relayer-v2.fly.dev` sirve los contratos v2 de testnet,
  `v0.5.0-alpha.1` de Protocolo RAÍZ, con [`fly.v2.toml`](fly.v2.toml). Antes se ensayó en esa misma
  app, con otros contratos v2 de testnet y cuentas desechables: el alta de un territorio, el registro
  de comercios, el faucet, el canje de una invitación, la métrica del aporte, `audit reconcile` y un
  reinicio sin perder datos. La baja de un comercio y la revocación de una credencial solo se han
  probado con los tests, contra una red de mentira que conoce las reglas de los contratos.
  **v2 y el operador:** además del archivo de despliegue de v1, el relayer lee uno de
  [esquema 2](docs/deployment.md#el-archivo-de-despliegue-deployments_file)
  (`"schema": "raiz-deployments/2"`), y con él firma por la cuenta del **operador**: la clave nunca
  es la del admin (si deriva a `admin`, no arranca). La variable de la clave pasa a llamarse
  `RELAYER_SIGNER_SECRET`; `RELAYER_ADMIN_SECRET` sigue valiendo. Los errores de los contratos de v2
  salen de su tabla de vectores, `config/vectors/errors.json`, que se comprueba por su SHA-256 al
  arrancar. `/v1/health` añade `deploymentsSchema`, `signerAccount`, `asset`, `blendPool` y, con el
  esquema 2, `release`.
  **Comercios:** con el esquema 2, `POST /v1/register-merchant` registra con la interfaz de v2
  —territorio, coordenadas en milésimas de grado y el hash de un consentimiento de la lista
  `CONSENT_HASHES`; sin la lista, el registro está apagado—, y `POST /v1/operator/merchants/deregister`,
  firmada con una llave `registry`, da de baja.
  **Credenciales:** el canje de una invitación emite con `Governance.issue_credential`, y
  `POST /v1/operator/credentials/revoke`, firmada con una llave `credentials`, revoca con
  `revoke_credential`; los dos, solo en los territorios sin admin propio.
  **Territorios:** `POST /v1/operator/territories`, firmada con una llave `registry`, da de alta un
  territorio en el Pool.
  **Índice y métrica:** el índice lee las fuentes de v2 (`payment_v2`, `execution_v2`,
  `credential_issued` y `credential_revoked`); `GET /v1/metrics/contribution?fromLedger=&toLedger=`
  da la métrica del aporte, con sus conteos y `complete`; `GET /v1/events`,
  `GET /v1/metrics/contribution` y `GET /v1/health` llevan CORS de solo lectura.
  **Conciliación:** `raiz-relayer audit reconcile` cruza las credenciales emitidas y revocadas en
  cadena con los canjes y las revocaciones de la base
  ([cómo](docs/operations.md#conciliar-las-credenciales-v2)). Sale con **0** si todo cuadra y el
  índice cubre el rango; **1** si hay descuadres; **2** si el uso es incorrecto; **3** si no hay
  descuadres pero no todo se puede afirmar (sin cobertura, sin atribuir, en curso o nada que
  conciliar), y **4** si no se pudo conciliar (archivo de esquema 1, o una base que no existe o no
  está al día).
  **Vigencia de las credenciales:** `raiz-relayer audit ttl-list` saca del índice las credenciales
  vivas, en el formato que lee la CLI de TTL de Protocolo RAÍZ
  ([cómo](docs/operations.md#la-lista-de-credenciales-para-la-cli-de-ttl-v2)).
  **Una base nueva para el relayer de v2** (recomendado, no obligatorio): desde esta versión la
  tarea de cada canje y de cada revocación anota el Governance contra el que se hizo, y
  `audit reconcile` cuenta por él. Con una base que viene de la 0.4.0, sus canjes y revocaciones
  quedan "sin atribuir" y la orden sale con 3. Además, como la carga de la tarea lleva ahora el
  Governance, cambia la huella de la petición: si se reutiliza la base, un canje o una revocación que
  se repite con la `idempotency-key` de una tarea aceptada antes de actualizar responde
  `422 IDEMPOTENCY_MISMATCH` mientras el diario la recuerde (24 h desde que terminó,
  `IDEMPOTENCY_TTL_MS`). Con una base nueva no pasa.
  **El rendimiento, apagado por defecto:** `VAULT_ENDPOINTS_ENABLED` pasa a `false`. `/v1/vault/*`
  responde `404 NOT_FOUND` sin gastar cupo y `/v1/health` dice `vaultEndpoints: false`. Con el valor
  por defecto los usaba la pantalla de rendimiento de la app 0.4.0 para mover fondos: lo lee de
  `/v1/health` y deja esa sección en modo lectura; el APY y las posiciones los lee de la cadena y
  siguen. La app de Fly `raiz-relayer` sigue en la 0.3.1, que los tiene encendidos. Para
  conservarlos, `VAULT_ENDPOINTS_ENABLED=true`.
  **Sonda:** cada paso corre con el despliegue de v1 y con el de v2, y la alarma de TTL salta por
  los dos (ver [Tests](#tests)).
  **Qué no cambia para quien usa v1:** con el archivo de v1 el relayer hace lo de la 0.4.0: las
  mismas rutas, cuerpos, códigos y cupos, el canje con `mint_resident`, el registro de comercios de
  v1, el faucet de USDC, `faucet.adminUsdcStroops` en `/v1/health` y ninguna ruta con CORS. No trae
  migraciones: la base de la 0.4.0 sirve tal cual. Cambia solo lo dicho arriba: la bóveda apagada
  por defecto, los campos nuevos de `/v1/health` (solo se añaden) y la huella de un canje que se
  repite con una llave de antes de actualizar, que responde `422 IDEMPOTENCY_MISMATCH` durante esas
  24 h. Cómo se actualiza: [De la 0.4.0 a la 0.5.0](docs/deployment.md#de-la-040-a-la-050).
- **0.4.0 — estado durable, invitaciones, índice de eventos y despliegue de referencia.** Capa de SQLite (`node:sqlite`, WAL,
  `synchronous=FULL`), migraciones versionadas con checksum, y los comandos `raiz-relayer migrate`,
  `backup` y `restore`. El servidor exige una base migrada al arrancar (`DATABASE_PATH`,
  `MIGRATE_ON_START`). Ver [Base de datos](docs/deployment.md#base-de-datos-sqlite). También: Node 24, licencia
  Apache-2.0 y acciones de CI fijadas por SHA.
  **Cupos durables y privacidad de la IP:** los cupos por address, por IP y globales se guardan en
  la base y sobreviven a un reinicio; la IP no se guarda ni se escribe en un log (va su seudónimo
  del día); el origen de la IP es configuración explícita (`CLIENT_IP_SOURCE`, `CLIENT_IP_HEADER`,
  `TRUSTED_PROXY_CIDRS`) y **por defecto es la conexión**: detrás de un proxy hay que declararlo.
  En los logs, `req` ya no trae `url`, `host`, `remoteAddress` ni `remotePort`: trae `method`,
  `route` y `client`. Ver [La IP del cliente](docs/data-inventory.md#la-ip-del-cliente).
  **Diario de tareas e idempotencia durable:** cada operación aceptada y cada sobre firmado se
  escriben en la base antes de salir; un reintento con la misma `idempotency-key` devuelve lo que
  pasó en la cadena también después de un reinicio o de un `SIGKILL`, y nunca se firma un segundo
  sobre mientras el primero pueda aplicarse. `IDEMPOTENCY_TTL_MS` pasa de 10 min a **24 h**,
  contadas desde que la tarea termina. Códigos nuevos: `503 TX_EXPIRED` (reintentable),
  `503 TX_OUTCOME_UNKNOWN` (no reintentable) y `RELAYER_RESTARTED`. `/v1/health` añade `jobs`. El
  envío deja de usar `getLatestLedger`. Comandos `raiz-relayer jobs list` y `jobs settle`. Ver
  [Diario de tareas](docs/operations.md#diario-de-tareas). **Cambia para la app:** tras un `TX_TIMEOUT` con hash,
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
  [Invitaciones](docs/operations.md#invitaciones). **Cambia para la app:** `POST /v1/mint-resident` responde siempre
  `403 INVITE_REQUIRED`. La app 0.4.0 ya publicada muestra el mensaje del servidor, que explica
  que hace falta un código y una versión nueva; hasta que esa versión exista, desde la app no se
  puede obtener la credencial. El resto de endpoints no cambia.
  **Índice de eventos:** el relayer copia a su base los eventos `payment` del Pool y `execution` del
  Treasury a medida que ocurren, cada uno una sola vez, y los sirve en `GET /v1/events` con los
  tramos en los que puede faltar algo (`complete`, `gaps`). De un pago no se guarda quién pagó.
  Migración 0003. Variables nuevas: `EVENT_INDEX_ENABLED`, `EVENT_INDEX_POLL_MS` y
  `EVENT_INDEX_START_LEDGER`. `/v1/health` añade `events`. Con una base nueva el índice empieza una
  semana atrás, que es lo que conserva el RPC: lo anterior no entra. Ver
  [Índice de eventos](docs/operations.md#índice-de-eventos). **No cambia nada para la app.**
  **Despliegue de referencia:** `compose.yaml` (servicio `migrate` de una pasada y servicio
  `relayer`, volumen con nombre, puerto solo en `127.0.0.1`, raíz de solo lectura, sin capacidades),
  y tres workflows: `compose-boot` lo levanta contra testnet en cada push, sin secretos;
  `testnet-e2e` hace un canje real con el firmante de la demo, en un entorno protegido; `release`
  publica la imagen en GHCR al etiquetar, con procedencia, SBOM y atestación. En la imagen: `npm ci
  --ignore-scripts`, etiquetas OCI (fuente, revisión, versión y licencia), la licencia dentro, y el
  código con dueño root (el usuario `node` solo puede escribir en `/data`). Ver
  [Docker Compose](docs/deployment.md#docker-compose-el-despliegue-de-referencia) y
  [Tests del despliegue](#tests-del-despliegue). **No cambia nada para la app.**
  **Informe de afirmaciones y versiones comprobables:** cada afirmación del
  [modelo de amenazas](docs/threat-model.md) lleva su identificador y sus tests, y `npm run claims`
  falla si alguna se queda sin respaldo. Al empujar un tag firmado, `release` comprueba el tag,
  corre los tests y el informe, publica la imagen con su atestación, hace un canje real con ella y
  deja un Release en borrador con el informe, el JUnit, el SBOM, el digest, `compose.yaml`, la
  evidencia del canje y los checksums; lo publica una persona. Ver
  [`docs/build.md`](docs/build.md). La documentación pasa a `docs/` y este README queda como
  portada. En desarrollo, `npm run dev` lee `.env` si existe.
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
  ([por qué](docs/threat-model.md#por-qué-se-quitó-la-api-key)). A cambio, cupos diarios **por IP** en los `POST`
  (faucet 10, registro 10, mint 10, vault 20; variables `*_PER_IP_DAILY`), visibles en `limits` de
  `/v1/health`. Compatible con los APK ya publicados: la cabecera se ignora y `RELAYER_APP_KEY`, si
  sigue definida, también (con un `warn` al arrancar). Cuerpos, respuestas y códigos de los `POST`
  no cambian; solo el nombre del cupo en los `429` diarios (`details.limit` y mensaje), que ahora
  dice `global` o `de esta red/IP`.
- **0.2.0 — rotación de clave.** La clave que firma puede ser un firmante de la cuenta admin, no
  solo su clave maestra (verificación on-chain al arrancar; `signer` y `signerAuthorized` en
  `/v1/health`).

## Relación con el SOW y la sesión B

- **D1 "Admin Relayer"** (SOW Instaward, WP1): este repo es el servicio. La aceptación de D1
  exige además que la app llame al relayer y que el APK no contenga secretos — eso es la
  **sesión B** (migración de la app Android). Las notas para esa migración (mapeo de códigos a
  `RaizErrorCode`, timeouts, idempotencia, health como feature-flag, faucet a G… vs C…, vault)
  están en [`docs/SESION_B_APP.md`](docs/SESION_B_APP.md).
- Decisiones de arquitectura: `Protocolo_Raiz/docs/PLAN_CLAUDE_CODE_SOW.md` (WP1). Los endpoints
  `vault/*` son una extensión fuera del SOW, apagados por defecto desde la 0.5.0: se encienden con
  `VAULT_ENDPOINTS_ENABLED=true`.
- Notas del SDK 17 (API XDR distinta a la de versiones anteriores): [`docs/SDK17_XDR.md`](docs/SDK17_XDR.md).

## Licencia

Apache 2.0 — ver [`LICENSE`](LICENSE) y [`NOTICE`](NOTICE). Las versiones 0.3.1 y anteriores se publicaron bajo MIT.

Cómo contribuir: [`CONTRIBUTING.md`](CONTRIBUTING.md). Cómo reportar una vulnerabilidad: [`SECURITY.md`](SECURITY.md).
