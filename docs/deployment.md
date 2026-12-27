# Despliegue de raiz-relayer

> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**

Cómo poner en marcha la versión 0.6.0 y mantenerla: el despliegue de referencia con Docker Compose,
sus puertos, volúmenes y secretos, las variables, la base de datos, el respaldo y la restauración,
la actualización, las llaves del operador y, al final, las notas de Fly.io.

Lo que se prueba y lo que no:

- **Se prueba en cada push** (workflow [`compose-boot`](../.github/workflows/compose-boot.yml), sin
  secretos): `compose.yaml` tal cual, con la imagen de ese commit, contra testnet. Arranque,
  migración, restricciones del contenedor, un respaldo con el relayer encendido, una restauración y
  un reinicio.
- **Se prueba al etiquetar** (workflow [`testnet-e2e`](../.github/workflows/testnet-e2e.yml)): un canje
  real con la imagen publicada.
- **Se ensayó una vez, a mano:** [pasar de la 0.5.0 a la 0.6.0](#de-la-050-a-la-060) con una base ya en
  uso, y volver atrás. Sin contenedor.
- **No se ha probado:** ese mismo paso con las imágenes, ni poner un proxy delante del puerto de Compose.
  Donde este documento habla de eso, lo dice.

## Requisitos

- Una máquina Linux con Docker Engine y Docker Compose v2. En CI corre con Docker Compose 5.1.3
  sobre `ubuntu-26.04`. La imagen publicada es `linux/amd64`.
- **Disco local** para el volumen: la base no funciona sobre NFS ni sobre carpetas compartidas.
- Salida HTTPS hacia el RPC y el Horizon de testnet (`RPC_URL`, `HORIZON_URL`).
- El reloj en hora: la firma del operador solo vale con menos de 120 segundos de desfase.
- El [archivo de despliegue](#el-archivo-de-despliegue-deployments_file) (`DEPLOYMENTS_FILE`): el de
  v1, que va en la imagen, o uno de esquema 2.
- La clave con la que firma el relayer (`RELAYER_SIGNER_SECRET`): la de la cuenta firmante —el admin
  con un despliegue v1, el operador con uno v2— o la de un firmante autorizado de ella. Con un
  despliegue v2, **nunca** la del admin.
- La entrada pública de la llave del operador (`OPERATOR_KEYS`), si se van a emitir invitaciones:
  [puesta en marcha](operations.md#puesta-en-marcha-una-vez).
- Una clave propia para los recibos (`RECEIPT_SIGNING_SECRET`), si se van a firmar los del pago
  diferido: [cómo](operations.md#los-recibos-del-pago-diferido-v2). Con ella, además, salida HTTPS
  hacia `android.googleapis.com`, de donde sale la lista de llaves revocadas.

**Una sola instancia por cuenta firmante. Dos instancias con volúmenes distintos no se ven entre sí.**
Hay una cuenta firmante y, por tanto, un solo número de secuencia en la red: dos relayers con la misma
cuenta se pisan la secuencia y cada uno lleva sus cupos, su diario y sus invitaciones.

## Docker Compose: el despliegue de referencia

[`compose.yaml`](../compose.yaml) levanta el relayer en una sola máquina, con la base en un volumen:

```bash
cp .env.example .env    # y dentro: RELAYER_SIGNER_SECRET, OPERATOR_KEYS y RELAYER_IMAGE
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
  ([La IP del cliente](data-inventory.md#la-ip-del-cliente)): sin eso, todos los clientes comparten cupo.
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

Respaldar, restaurar y actualizar tienen su sección más abajo. Este despliegue se prueba en cada
push: ver [Tests del despliegue](../README.md#tests-del-despliegue).

## Puertos

| Puerto | Dónde | Para qué |
|---|---|---|
| `8080/tcp` | dentro del contenedor (`HOST=0.0.0.0` y `PORT=8080`, fijados en `compose.yaml`) | La API HTTP, sin TLS |
| `127.0.0.1:8080` | en la máquina | Lo único que publica Compose. Desde otra máquina no se alcanza |

Hacia fuera, el relayer solo abre conexiones HTTPS al RPC y al Horizon de testnet y, para firmar
recibos del pago diferido, a `android.googleapis.com`. No hay puerto de
administración ni de métricas: quien opera tiene `/v1/health`, que es público, y el CLI dentro del
contenedor.

El relayer no habla TLS. Para abrirlo a otras máquinas va un proxy delante, en la misma máquina,
que termine TLS y reenvíe a `127.0.0.1:8080`; y hay que decirle al relayer de dónde sale la IP del
cliente ([más abajo](#detrás-de-un-proxy-de-dónde-sale-la-ip-del-cliente)).

El `HEALTHCHECK` de la imagen sondea `/v1/live` dentro del contenedor. Un proxy o un orquestador
debe sondear esa misma ruta y no `/v1/health`, que responde `503` cuando cae la red de Stellar.

## Volúmenes

| Qué | Dónde se monta | Qué hay |
|---|---|---|
| `raiz-relayer-data`, volumen con nombre | `/data` | La base (`relayer.db`, con `relayer.db-wal` y `relayer.db-shm`), las instantáneas automáticas (`relayer.db.pre-migrate-v…`, `relayer.db.pre-restore-…`, cada una con su `.sha256`), las bases dañadas que `restore` apartó (`relayer.db.damaged-…`, con su `-wal` y su `-shm`) y los respaldos que se escriban ahí |
| `tmpfs` | `/tmp` | En memoria. Se pierde al parar |
| la imagen | `/` | Solo lectura |

Todo lo que el relayer sabe está en ese volumen: cupos, diario de tareas, invitaciones, auditoría,
índice de eventos y recibos ([inventario de datos](data-inventory.md)). Perderlo sin respaldo es perder
las invitaciones que estaban sin canjear —dejan de existir para el relayer— y la auditoría; el
índice de eventos solo se puede volver a llenar con lo que el RPC conserve, unos siete días.

- `docker compose down` conserva el volumen. `docker compose down --volumes` lo borra.
- Las instantáneas automáticas no se borran solas. Hay que vigilar el espacio y borrar las que ya
  no hagan falta, después de copiarlas fuera si se quieren conservar.
- La base y sus respaldos quedan con permisos solo para el usuario `node` del contenedor.

## Secretos

| Secreto | Dónde vive | Quién puede verlo |
|---|---|---|
| `RELAYER_SIGNER_SECRET` (o `RELAYER_ADMIN_SECRET`, su nombre hasta la 0.4.0) | El archivo `.env` de la máquina, y de ahí el entorno del contenedor `relayer` | Quien tenga acceso a esa máquina o a su Docker (`docker inspect` lo muestra) |
| `RECEIPT_SIGNING_SECRET`, si se firman recibos del pago diferido | El mismo `.env`, y de ahí el mismo contenedor | Las mismas personas. No mueve fondos: con ella se pueden firmar [recibos falsos](operations.md#si-la-clave-de-los-recibos-se-compromete) |
| La clave del admin, con un despliegue v2 | En frío, fuera de esta máquina. El relayer no la tiene y no arranca con ella | Quien la custodia. Firma las transacciones del admin, como las de [rotar la cuenta del operador](operations.md#runbook-rotar-la-cuenta-del-operador-v2) |
| La clave secreta del operador | Un archivo en la máquina **del operador**, el que escribe `invites keygen --out` | Solo el operador. El relayer no la tiene y no la necesita |

No hay más. `OPERATOR_KEYS` lleva claves públicas y no es un secreto; tampoco lo son
`RELAYER_IMAGE` ni el resto de variables.

- `.env` va con permisos solo para su dueño (`chmod 600 .env`). No entra en el repositorio
  (`.gitignore`) ni en la imagen (`.dockerignore`), y el servicio `migrate` no lo recibe.
- El relayer no escribe ninguno de los dos en un log, ni al arrancar ni en un error.
- **La base no está cifrada.** No guarda secretos: guarda hashes de códigos, seudónimos de IP y
  las sales de dos días con las que se calculan, y direcciones de Stellar, que son públicas. Los
  respaldos llevan lo mismo. El detalle está en el [inventario de datos](data-inventory.md).
- En GitHub el secreto se sigue llamando `RELAYER_ADMIN_SECRET`: existe solo en el entorno
  protegido `testnet`, y solo lo recibe el workflow `testnet-e2e`, que lo escribe en el `.env` con
  ese nombre. El relayer lo acepta así y lo avisa al arrancar.
- Si la clave del firmante se filtra, o toca cambiarla:
  [rotación de la clave del admin](operations.md#runbook-rotación-de-la-clave-del-admin). Si es la del
  operador: [si la llave del operador se compromete](operations.md#si-la-llave-del-operador-se-compromete).

## Variables de entorno

Copia `.env.example` a `.env`. Obligatorias:

| Variable | Significado |
|---|---|
| `NETWORK` | Debe ser exactamente `testnet`. Cualquier otro valor → el proceso no arranca. |
| `RELAYER_SIGNER_SECRET` | Clave `S…` con la que firma el relayer: la de la cuenta firmante o la de un firmante autorizado de ella. La **cuenta** sale del [archivo de despliegue](#el-archivo-de-despliegue-deployments_file) y no depende de esta variable: `admin` con el esquema 1 (en testnet, `GBLS7PL5…`), `operator` con el 2. Con el esquema 2 **nunca** es la clave del admin: si deriva a `admin`, el proceso no arranca. Si la clave no puede firmar por la cuenta firmante, el proceso no arranca ([verificación on-chain](#verificación-del-firmante-al-arrancar)). Nunca al repo ni a logs. |

`RELAYER_ADMIN_SECRET`, el nombre que tenía hasta la 0.4.0, **sigue valiendo**, para que una
configuración de la 0.4.0 arranque igual. Si es la única que está, el relayer la usa y el arranque
escribe un único `warn`, sin el valor:

```
RELAYER_ADMIN_SECRET es el nombre que tenía la clave hasta la 0.4.0: se usa como RELAYER_SIGNER_SECRET. Renombra la variable; si están las dos con valores distintos, el relayer no arranca
```

Con las dos definidas y el mismo valor arranca sin aviso; con valores distintos, no arranca. Una
variable vacía cuenta como definida y no es una clave: con `RELAYER_SIGNER_SECRET=` sin valor en
`.env`, como viene en `.env.example`, el relayer no arranca aunque la clave venga en
`RELAYER_ADMIN_SECRET` (el mensaje dice que `RELAYER_SIGNER_SECRET` no es una seed). Pon ahí la
clave o borra la línea.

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
| `RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC. Solo `https` |
| `HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon (preflights de cuenta/trustline/balance). Solo `https` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Escucha HTTP |
| `FAUCET_AMOUNT_STROOPS` | `200000000` | Monto del faucet (20 USDC, 7 decimales) |
| `RATE_FAUCET_PER_ADDRESS_MINUTES` | `10` | Ventana por address del faucet |
| `RATE_FAUCET_DAILY` | `50` | Cupo diario global del faucet |
| `RATE_REGISTER_DAILY` | `20` | Cupo diario de `register-merchant` |
| `RATE_MINT_DAILY` | `20` | Credenciales de residente que se emiten al día, en total (canjes de invitación aceptados) |
| `RATE_VAULT_DAILY` | `20` | Cupo diario conjunto de `vault/*` |
| `RATE_PER_IP_PER_MINUTE` | `60` | Limitador por IP y minuto, en memoria. Cubre también los 404. La clave es el seudónimo de [la IP del cliente](data-inventory.md#la-ip-del-cliente) |
| `FAUCET_PER_IP_DAILY` | `10` | Cupo diario **por IP** del faucet (misma clave de IP que el limitador por minuto) |
| `REGISTER_PER_IP_DAILY` | `10` | Cupo diario por IP de `register-merchant` |
| `REDEEM_FAILURES_PER_IP_PER_HOUR` | `10` | Canjes de invitación **rechazados** que se le admiten a una IP en una hora. Los que salen bien no cuentan |
| `OPERATOR_KEYS` | `[]` | Llaves del operador: un arreglo JSON de `{ "id", "publicKey", "purpose": "invites" \| "registry" \| "credentials", "status": "active" \| "retired" }`, hasta 32. Solo claves **públicas** (`G…`); con una secreta el proceso no arranca. Cada propósito, con su propio par de claves. Ver [Llaves del operador y sus propósitos](operations.md#llaves-del-operador-y-sus-propósitos) |
| `VAULT_PER_IP_DAILY` | `20` | Cupo diario por IP conjunto de `vault/*` (deposit + redeem) |
| `VAULT_ENDPOINTS_ENABLED` | `false` | `true` → enciende `/v1/vault/*`. Apagados, que es lo que hay desde la 0.5.0, responden `404 NOT_FOUND` sin gastar cupo y `/v1/health` dice `vaultEndpoints: false`: la pantalla de rendimiento de la app 0.4.0 deja "Mover fondos" en modo lectura ([la bóveda](api.md#post-v1vaultdeposit-y-post-v1vaultredeem-extensión-fuera-del-sow)) |
| `LOG_LEVEL` | `info` | pino (`fatal…trace`, `silent`) |
| `DEPLOYMENTS_FILE` | `config/deployments.testnet.json` | El [archivo de despliegue](#el-archivo-de-despliegue-deployments_file): el de v1 (el de la imagen, copia literal del `deployments.json` del monorepo) o uno de esquema 2 (el de testnet va en la imagen: `config/deployments.v2.testnet.json`) |
| `QUEUE_CAP` | `20` | Jobs en espera antes de `503 QUEUE_FULL` |
| `JOB_DEADLINE_MS` | `70000` | Deadline del pipeline por job (simulate → poll) |
| `RPC_REQUEST_TIMEOUT_MS` | `15000` | Timeout de **cada** request HTTP al RPC/Horizon (un upstream colgado no bloquea la cola) |
| `JOB_TIMEOUT_MS` | `90000` | Timeout duro del job. Regla validada al arrancar: `JOB_TIMEOUT_MS >= JOB_DEADLINE_MS + RPC_REQUEST_TIMEOUT_MS + 5000` (el deadline puede vencer en mitad de una request al RPC que aún tarda hasta `RPC_REQUEST_TIMEOUT_MS`) |
| `SUBMIT_ATTEMPTS` | `5` | Reintentos de `sendTransaction` ante `TRY_AGAIN_LATER` / red |
| `SUBMIT_BACKOFF_MS` | `3000` | Espera entre reintentos |
| `TX_TIMEOUT_SECONDS` | `30` | `maxTime` de la transacción. Es también lo máximo que un sobre puede quedar "en vuelo": pasado ese tiempo la red ya no lo aplica. Mínimo, 20: stellar-core no admite en su cola un sobre cuyo `maxTime` quede a menos de unos dos ledgers de su hora (10 s con ledgers de 5 s). El `maxTime` se fija al construir el sobre, antes de simularlo, así que ese margen corre desde que se construye hasta que llega al nodo. Con 10 s el sobre llegaría caducado en cuanto tardara un segundo; con 20 s le quedan unos 10 s para simularlo, firmarlo y llegar. Con el mínimo, una simulación lenta basta para un `txTooLate` (una sola que agote `RPC_REQUEST_TIMEOUT_MS` se come esos 10 s). Es seguro por [TM-DUR-05](threat-model.md#durabilidad): un `txTooLate` no se toma por rechazo y no sale otro sobre mientras el primero pueda aplicarse; pero la petición espera a que su sobre caduque y acaba sin aplicarse |
| `IDEMPOTENCY_TTL_MS` | `86400000` | Cuánto responde una tarea terminada por su `idempotency-key`, **contado desde que terminó** (24 h). Pasado ese plazo se borra del diario. Tiene que ser más largo que cualquier caída razonable del relayer: con 10 min, un reintento tras media hora sin servicio ejecutaría la operación dos veces |
| `HEALTH_CACHE_MS` | `10000` | Caché de `/v1/health` (la ida a RPC/Horizon se corta a los 8 s, fijo) |
| `DATABASE_PATH` | `./data/relayer.db` | Archivo de la [base de datos](#base-de-datos-sqlite). En la imagen de contenedor, `/data/relayer.db`. Debe estar en un sistema de archivos local |
| `MIGRATE_ON_START` | `false` | `true` → si faltan migraciones, el servidor las aplica al arrancar en vez de negarse. Para plataformas donde no se puede correr un paso previo con el volumen montado |
| `EVENT_INDEX_ENABLED` | `true` | `false` → este proceso no lee eventos de la red. `GET /v1/events` sigue sirviendo lo que ya está guardado. Si pasa apagado más de lo que conserva el RPC (unos 7 días), al encenderlo queda un [hueco](operations.md#huecos) |
| `EVENT_INDEX_POLL_MS` | `10000` | Cada cuánto se le pregunta al RPC por eventos nuevos, contado desde que termina la pasada anterior. Mínimo, 1000 |
| `EVENT_INDEX_START_LEDGER` | — | Desde qué ledger responde el [índice de eventos](operations.md#índice-de-eventos): por ejemplo, el del despliegue de los contratos. Solo vale para una fuente que todavía no existe en la base. Sin ella, una fuente nueva empieza en lo más antiguo que conserve el RPC. Ver [Desde dónde empieza](operations.md#desde-dónde-empieza) |
| `CONSENT_HASHES` | — | Solo con el esquema 2: los consentimientos que acepta el [registro de comercios](api.md#post-v1register-merchant--poolregister_merchantmerchant-territory_id-name-category-lat_e3-lng_e3-consent-esquema-2). Cada uno es el SHA-256, en 64 caracteres hexadecimales, de los bytes del manifiesto de consentimiento que muestra la app; el manifiesto lo publica el E3. Separados por comas o espacios. **Sin ninguno, el registro de comercios está apagado**: responde `404` y el resto del relayer funciona. Ver [La lista de consentimientos](#la-lista-de-consentimientos-consent_hashes) |
| `POCKET_DEPLOYMENT_FILE` | — | Solo con el esquema 2: el archivo de despliegue de `pocket`, el contrato del [pago diferido](#el-contrato-del-pago-diferido-pocket_deployment_file). El de testnet va en la imagen: `config/deployments.pocket.testnet.json`. Sin ella, el pago diferido está apagado |
| `RECEIPT_SIGNING_SECRET` | — | Clave `S…` con la que se firman los [recibos](api.md#post-v1pocketsidreceipts--los-recibos-de-un-bolsillo-esquema-2) del pago diferido, y nada más. Si es la que firma transacciones, la del admin o la de una llave del operador, el proceso no arranca. Sin ella no se firma ningún recibo y el arranque lo avisa. Nunca al repo ni a logs |
| `POCKET_APP` | RAÍZ | La app que tiene que haber creado las llaves de un bolsillo: `<paquete>:<SHA-256 del certificado de su firma>`. Por defecto, RAÍZ como la firman sus versiones publicadas. Solo se cambia para probar con otra |
| `CLIENT_IP_SOURCE` | `socket` | De dónde sale [la IP del cliente](data-inventory.md#la-ip-del-cliente): `socket` (la dirección de la conexión; las cabeceras se ignoran) o `header` (una cabecera que escribe tu proxy). **Detrás de un proxy hay que poner `header`**: con `socket` todos los clientes comparten cupo |
| `CLIENT_IP_HEADER` | — | Con `header`: la cabecera que escribe el proxy (en Fly, `fly-client-ip`). Obligatoria en ese modo |
| `TRUSTED_PROXY_CIDRS` | — | Con `header`: bloques CIDR, separados por comas, desde los que se acepta la cabecera (en Fly, `172.16.0.0/12`). Obligatoria en ese modo. Desde cualquier otra dirección la cabecera se ignora |

Consecuencia para el cliente (sesión B): el **timeout HTTP de la app debe ser ≥ 95 s**
(`JOB_DEADLINE_MS` 70 s + `RPC_REQUEST_TIMEOUT_MS` 15 s + margen), porque una respuesta válida
puede tardar hasta `JOB_TIMEOUT_MS`. Ver [`docs/SESION_B_APP.md`](SESION_B_APP.md).

### El archivo de despliegue (`DEPLOYMENTS_FILE`)

El relayer lee dos esquemas y los distingue por el campo `schema`:

| Esquema | Cómo se reconoce | Cuenta firmante | Activo del faucet |
|---|---|---|---|
| 1 (v1) | sin `schema` | `admin` | el USDC de `usdc_sac` y `usdc_issuer` |
| 2 (v2) | `"schema": "raiz-deployments/2"` | `operator` | el de `asset`: contrato, código y emisor |

Cualquier otro valor de `schema` impide arrancar. El mensaje no repite el valor, por si fuera una
clave pegada ahí por error: solo dice qué es (un texto, un número…).

**Esquema 1.** Es el archivo de v1, el de la imagen (`config/deployments.testnet.json`), y se lee
exactamente como en la 0.4.0: `network`, `admin`, `usdc_sac`, `usdc_issuer`, los cinco contratos
(`pool`, `governance`, `treasury`, `rewards`, `yield_adapter`) y, opcionales, `blend_pool` y
`deployed_at`. Con él el relayer se comporta como la 0.4.0, salvo la bóveda, que desde la 0.5.0 hay
que encender ([De la 0.4.0 a la 0.5.0](#de-la-040-a-la-050)).

**Esquema 2.** Lo escribe el workflow de despliegue de v2 (`deploy-testnet`, en el monorepo), con
esta forma exacta (4.5 del plan del SOW 2); todos los campos son obligatorios. El de testnet va en
este repo, copia literal, en `config/deployments.v2.testnet.json`: así entra en la imagen, que lleva
la carpeta `config/`, y lo vigila la [sonda](../README.md#tests). Cada despliegue nuevo de v2 se
copia aquí con un PR.

```json
{
  "schema": "raiz-deployments/2",
  "network": "testnet",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "release": "v0.5.0-alpha.1",
  "admin": "G…",
  "operator": "G…",
  "asset": { "contract": "C…", "code": "USDC", "issuer": "G…" },
  "blendPool": "C…",
  "contracts": {
    "pool":          { "id": "C…", "wasmHash": "<hex>" },
    "governance":    { "id": "C…", "wasmHash": "<hex>" },
    "treasury":      { "id": "C…", "wasmHash": "<hex>" },
    "rewards":       { "id": "C…", "wasmHash": "<hex>" },
    "yield_adapter": { "id": "C…", "wasmHash": "<hex>" }
  }
}
```

Al arrancar se comprueba, y si algo no cuadra el proceso no arranca con un mensaje que nombra el
campo (`  - asset.contract: …`):

- `admin`, `operator` y `asset.issuer` son cuentas `G…`; `asset.contract`, `blendPool` y cada `id`,
  contratos `C…`;
- cada `wasmHash` tiene 64 caracteres hexadecimales en minúsculas;
- `network` es exactamente `testnet`, y `networkPassphrase`, la de testnet, la misma del relayer;
- `release` es `v` y una versión semver, con o sin prerrelease (`v0.5.0-alpha.1`);
- `asset.code` tiene de 1 a 12 letras o cifras, y `asset.contract` es el contrato del activo
  `code:issuer` en testnet (se calcula sin red): el faucet paga con uno a las cuentas `G…` y con el
  otro a las `C…`;
- `admin` y `operator` son cuentas distintas;
- los cinco `id`, `asset.contract` y `blendPool` son siete contratos distintos: el relayer atribuye
  los errores de contrato por la dirección, y con dos campos en la misma el de uno se atribuiría al
  otro. El mensaje nombra los dos campos;
- no hay ningún campo de más, en ningún nivel: el archivo lo escribe un workflow, y un campo que el
  relayer no conoce es un error suyo.

Los `wasmHash` se validan, pero el relayer no los usa. Con el esquema 2 la clave
(`RELAYER_SIGNER_SECRET`) es la de la cuenta del operador o la de un firmante suyo, **nunca la del
admin**: si deriva a `admin`, el proceso no arranca, antes de abrir la base y sin tocar la red. La
clave del admin vive en frío y solo firma lo que es del admin, como [rotar la cuenta del
operador](operations.md#runbook-rotar-la-cuenta-del-operador-v2).

Lo que hace esta versión con un archivo de esquema 2, y lo que todavía no:

- Firma por la cuenta del operador, verifica esa clave al arrancar y en `/v1/health`, y el faucet
  paga desde esa cuenta, con el activo de `asset`.
- Traduce los errores de los contratos de v2 con su tabla de vectores, `config/vectors/errors.json`
  ([la tabla](api.md#errores-de-los-contratos-de-v2)). La lee al arrancar: si falta, o si su
  SHA-256 no es el que espera la versión, no arranca. Va en la imagen, dentro de `config/`; quien
  monte otro `config/` encima tiene que llevarla.
- Da de alta territorios en el Pool: `POST /v1/operator/territories`, firmada con una llave
  `registry` ([cómo](operations.md#dar-de-alta-un-territorio-v2)).
- Registra comercios con la interfaz de v2 (`POST /v1/register-merchant`, con coordenadas en
  milésimas y un consentimiento de [`CONSENT_HASHES`](#la-lista-de-consentimientos-consent_hashes)) y
  los da de baja por petición del operador: `POST /v1/operator/merchants/deregister`, firmada con
  una llave `registry` ([cómo](operations.md#dar-de-baja-un-comercio-v2)).
- El canje de una invitación emite la credencial con `Governance.issue_credential`, y
  `POST /v1/operator/credentials/revoke`, firmada con una llave `credentials`, la revoca con
  `revoke_credential` ([cómo](operations.md#revocar-una-credencial-v2)). Los dos solo en los
  territorios sin admin propio, donde la autoridad es la cuenta del operador.
- El [índice de eventos](operations.md#las-fuentes-de-v2) lee los contratos v2: los pagos del Pool,
  las ejecuciones del Treasury y las credenciales de Governance, con sus decodificadores de v2.
  `GET /v1/events` sirve los pagos y las ejecuciones, no las credenciales, y
  `GET /v1/metrics/contribution` da la métrica del aporte. Esas dos rutas y `GET /v1/health` llevan
  CORS.
- `audit reconcile` cruza esas credenciales con los canjes y las revocaciones de la base
  ([cómo](operations.md#conciliar-las-credenciales-v2)). Cuenta los que llevan anotado el Governance
  contra el que se hicieron, cosa que el relayer hace desde esta versión. Por eso se recomienda, sin
  ser obligatorio, que el relayer de v2 empiece con una base nueva: los canjes de una base que viene
  de la 0.4.0 no lo llevan y salen aparte, "sin atribuir".
- Cobra los sobres del pago diferido, si se le da el archivo de
  [`pocket`](#el-contrato-del-pago-diferido-pocket_deployment_file). Si además se le da una clave para
  eso, firma sus recibos.
- Los endpoints de la bóveda están apagados por defecto, con cualquier esquema. Si se encienden
  (`VAULT_ENDPOINTS_ENABLED=true`), llaman a los contratos con la interfaz de v1: con v2 no se han
  probado.

### La lista de consentimientos (`CONSENT_HASHES`)

Con el esquema 2, un comercio se registra con el hash del manifiesto de consentimiento que aceptó
en la app, y el relayer solo acepta los de esta lista: un `consent` que no está en ella responde
`422 CONSENT_NOT_ALLOWED` sin tocar la red (TM-V2-03, en el
[modelo de amenazas](threat-model.md#interfaz-v2)).

- **Qué es cada hash.** El SHA-256 de los bytes exactos del manifiesto de consentimiento que muestra
  la app, en 64 caracteres hexadecimales. El manifiesto lo publica el E3; con cada versión nueva hay
  un hash nuevo. Si el archivo publicado es el que muestra la app, el hash se calcula así:

  ```bash
  sha256sum manifiesto-consentimiento-v1.txt   # la primera columna es el hash
  ```

- **El formato.** Los hashes van separados por comas o por espacios; se aceptan en mayúsculas o
  minúsculas y uno repetido cuenta una vez. Si una entrada no es un hash de 64 caracteres
  hexadecimales, o es el hash a cero (el que el Pool rechaza: `ConsentRequired`), el relayer **no
  arranca**, y el mensaje dice qué entrada es (la 1.ª, la 2.ª…) sin repetir su valor.
- **Sin ninguno, el registro está apagado.** Sin la variable, vacía o con solo separadores, el
  relayer arranca y `POST /v1/register-merchant` responde `404 NOT_FOUND` con un mensaje que nombra
  `CONSENT_HASHES`, sin leer el cuerpo ni la red. Se eligió así y no negarse a arrancar: el resto del
  relayer —el canje, el faucet, las lecturas— no depende de la lista, y se puede desplegar antes de
  que el E3 publique su manifiesto.
- **Un manifiesto nuevo.** Se añade su hash a la lista y se reinicia el relayer. Quitar el hash de
  una versión anterior deja de aceptar registros con ella; los comercios ya registrados no cambian.
- Con el esquema 1 la lista se valida igual, pero no se usa: el registro es el de la 0.4.0.

### El contrato del pago diferido (`POCKET_DEPLOYMENT_FILE`)

`pocket`, el contrato del [pago diferido](https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md), se despliega aparte de los cinco de v2 y tiene su
propio archivo, que publica el monorepo. El de testnet va en este repo, copia literal, en
`config/deployments.pocket.testnet.json`. Cada despliegue nuevo se copia aquí con un PR.

El archivo dice en qué red, contra qué Pool y con qué activo se desplegó. Si no son los de
`DEPLOYMENTS_FILE`, o si le falta o le sobra un campo, el relayer no arranca y el mensaje dice cuál.
Con un `pocket` de otro Pool firmaría recibos de bolsillos que sus comercios no pueden cobrar.

Con el archivo basta para [cobrar sobres](api.md#post-v1envelopes--cobrar-un-sobre-esquema-2). Los
recibos piden además su clave, `RECEIPT_SIGNING_SECRET`.

Con un despliegue de esquema 1 no hay pago diferido, y el relayer no arranca si se le da este
archivo.

### Verificación del firmante al arrancar

Hasta la 0.1.0 el proceso exigía que la clave derivara exactamente a `deployments.admin`. Desde la
0.2.0 la clave puede ser un firmante de la cuenta, así que la comprobación pasa a hacerse **contra el
ledger**, con el mismo espíritu (nunca correr con una clave que no puede firmar por la cuenta
firmante): antes de escuchar, el proceso carga de Horizon la cuenta firmante —el admin con el
esquema 1, el operador con el 2— y busca la clave pública del secreto entre sus `signers`.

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

## Base de datos (SQLite)

La base guarda los **cupos** (`quota_windows`), las sales del seudónimo de IP (`daily_salts`), el
**diario de tareas**, con la idempotencia (`jobs` y `job_attempts`), las **invitaciones**
(`invites`), las llaves públicas del operador y los nonces de sus peticiones (`operator_keys`,
`operator_nonces`), la **auditoría** (`audit_events`), el **índice de eventos** (`event_sources`,
`events`, `event_gaps`) y los **recibos** y los **cobros** del pago diferido (`pocket_receipts`,
`pocket_settlements`). El servidor la exige, ya migrada, al arrancar. Qué hay en cada tabla y
cuánto dura: [inventario de datos](data-inventory.md).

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
corre en su propia transacción y deja su SHA-256 en la tabla `schema_migrations`. Ese checksum
cubre el texto de la migración, no el esquema que resulta: un índice o una tabla que alguien quite o
cambie a mano en la base no lo detectan ni el arranque ni `restore`.

**El servidor no migra por su cuenta.** Al arrancar compara versión y checksums:

| La base está… | Qué hace el servidor |
|---|---|
| al día | arranca |
| vacía o atrasada | sale con código 1 y dice que hay que correr `raiz-relayer migrate` (con `MIGRATE_ON_START=true`, migra y arranca) |
| más nueva que el código | sale con código 1: hay que arrancar la versión que la migró o restaurar un respaldo. No hay vuelta atrás automática |
| con una migración que no coincide con la del código | sale con código 1 y no la toca |

Antes de migrar una base que ya tenía un esquema anterior se guarda una instantánea al lado,
`<base>.pre-migrate-v<versión>-<fecha>`, con su `.sha256`. Si esa instantánea no se puede escribir,
no se migra. Las instantáneas no se borran solas. Una migración que falla también deja la suya al
lado de la base, con ese nombre y su `.sha256`. Si solo faltaba una migración, la base queda como
estaba. Si faltaban varias, las anteriores a la que falló quedan aplicadas, porque cada una va en
su propia transacción, y esa instantánea es la única vuelta atrás: no la borres hasta que la
migración termine. Cada intento fallido deja otra copia entera, así que con `MIGRATE_ON_START=true` y una plataforma
que reinicia sola se acumulan.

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
node dist/cli.js audit reconcile --json
```

Estos leen `DATABASE_PATH` (o `--db <ruta>`) y nada más —`audit reconcile` lee además
`DEPLOYMENTS_FILE`—: no necesitan `RELAYER_SIGNER_SECRET` y ninguno toca la red. Salen con 0 si
todo fue bien, con 1 si el comando falló (una línea `Error [CÓDIGO]: …`) y con 2 si el uso es
incorrecto. `audit reconcile` tiene los suyos: 0 si todo cuadra, 1 si hay descuadres, 2 si el uso
es incorrecto, 3 si no los hay pero algo no se puede afirmar y 4 si no pudo conciliar
([qué significan](operations.md#conciliar-las-credenciales-v2)). Una opción que no va con el comando
es uso incorrecto: no se acepta en silencio.

Los de `invites` (`keygen`, `issue`, `list`, `revoke`) son de otra clase: corren en la máquina del
operador, hablan con un relayer por HTTP y no abren ninguna base. Están en
[Invitaciones](operations.md#invitaciones).

- **`backup <archivo>`** escribe una instantánea consistente en un solo archivo y, al lado,
  `<archivo>.sha256` (formato de `sha256sum`, se comprueba con `sha256sum -c`). Se puede correr
  **con el relayer encendido**: trae lo confirmado hasta ese momento. Nunca sobrescribe.
- **`restore <archivo>`** exige el `.sha256`. Sobre una copia de la instantánea comprueba el
  checksum, la integridad de SQLite y que el archivo es del relayer; si es de una versión anterior
  del esquema, la migra. Solo entonces sustituye la base, y **se niega si otra conexión la tiene
  abierta**: hay que detener el relayer antes. Si la base que había tenía datos, queda guardada en
  `<base>.pre-restore-<fecha>`. Si está dañada (SQLite no la puede abrir o no la puede copiar
  entera) y su cabecera dice que es del relayer, no hay copia que sacar: se aparta, con su `-wal` y
  su `-shm`, a `<base>.damaged-<fecha>`, la salida dice dónde quedó y la restauración sigue. No se
  borra nada. Un archivo dañado cuya cabecera no dice que sea del relayer no se toca: apártalo tú.
  Tampoco uno vacío (0 bytes) con un `-wal` que tiene datos, porque SQLite borraría ese `-wal` al
  abrirlo. Si algo falla, la base queda como estaba (si estaba dañada y ya se había apartado, el
  error dice dónde quedó; si falló al apartar el archivo principal cuando SQLite ya había borrado
  el `-wal`, dice dónde quedó la copia de ese `-wal`).

- **`jobs list`** muestra las tareas del [diario](operations.md#diario-de-tareas), las más recientes primero
  (`--state <estado>`, `--limit <n>` —50 por defecto—, `--json`). De cada una, su estado, el código
  de su error y sus sobres, con el hash y el número de secuencia. **No muestra** la entrada de la
  operación, su `idempotency-key` ni el sobre firmado. Abre la base en solo lectura.
- **`jobs settle <id>`** cierra a mano una tarea en revisión, después de comprobar su hash en un
  explorador ([runbook](operations.md#runbook-una-tarea-en-revisión)): `--applied --ledger <n>` o
  `--not-applied`. Solo actúa sobre tareas en `needs_review`. Se puede correr con el relayer
  encendido. Si la tarea es el canje de una invitación, la invitación se cierra con ella, y la
  decisión queda en la auditoría (`job.settled`); todo en una transacción.
- **`audit verify`** recorre la cadena de [auditoría](operations.md#auditoría) y sale con 1 en la primera fila
  alterada o que falte, y también si la tabla tiene alguna fila que no está en la cadena. Con
  `--checkpoint <n>:<hash>` la compara además con un punto de control
  guardado fuera (el `audit.count` y el `audit.head` que publicó `/v1/health` en algún momento):
  es lo que detecta una cadena recortada por el final o reescrita entera. Al terminar muestra el
  punto de control de ese momento. Solo lectura.
- **`audit tail`** muestra los últimos eventos (`--limit <n>` —20 por defecto—, `--json`). Solo
  lectura.
- **`audit reconcile`** cruza las credenciales que emitió y revocó en la cadena el Governance del
  archivo de despliegue, tal como las guardó el índice, con los canjes y las revocaciones de la base
  (`--from-ledger <n>`, `--to-ledger <n>`, `--admin-territory <hex64>` —se puede repetir—, `--json`).
  Solo con un despliegue de esquema 2. Solo lectura; sirve también contra una instantánea restaurada
  ([cómo leerla](operations.md#conciliar-las-credenciales-v2)).

`jobs` y `audit` nunca crean ni migran una base: con una ruta mal escrita o un esquema atrasado,
fallan y lo dicen.

El checksum importa: SQLite no guarda uno por página, así que un byte cambiado dentro de un dato
pasa su comprobación de integridad. Solo el SHA-256 lo detecta, y hay un test que lo demuestra.

Es una herramienta local, no un servicio de respaldo: dónde se guardan las instantáneas, cada
cuánto y cuántas se conservan lo decide quien opera el relayer.

## Respaldo y restauración

Con Compose, los comandos corren dentro del contenedor y lo que escriben va a `/data`.

**Respaldar**, con el relayer encendido:

```bash
docker compose exec -T relayer node dist/cli.js backup /data/respaldo-2026-12-11.snapshot
docker compose cp relayer:/data/respaldo-2026-12-11.snapshot .
docker compose cp relayer:/data/respaldo-2026-12-11.snapshot.sha256 .
sha256sum -c respaldo-2026-12-11.snapshot.sha256
docker compose exec -T relayer rm /data/respaldo-2026-12-11.snapshot /data/respaldo-2026-12-11.snapshot.sha256
```

El archivo trae lo confirmado hasta ese momento. Hay que sacarlo de la máquina: un respaldo que
se queda en el volumen se pierde con él. Lleva lo mismo que la base, también las sales y los
seudónimos de ese día ([lo que eso implica](data-inventory.md#lo-que-esto-no-es)).

**Restaurar** desde un archivo que está fuera del volumen:

```bash
docker compose stop relayer        # la restauración se niega mientras el relayer tenga la base abierta
docker compose run --rm -T migrate sh -c 'cat > /data/respaldo-2026-12-11.snapshot' < respaldo-2026-12-11.snapshot
docker compose run --rm -T migrate sh -c 'cat > /data/respaldo-2026-12-11.snapshot.sha256' < respaldo-2026-12-11.snapshot.sha256
docker compose run --rm migrate node dist/cli.js restore /data/respaldo-2026-12-11.snapshot
docker compose up -d
curl -s http://127.0.0.1:8080/v1/health | jq '{ok, version, jobs, audit}'
```

Los dos `cat` meten el archivo en el volumen escrito por el usuario del contenedor.
`docker compose cp` hacia el contenedor lo dejaría con dueño `root` y los permisos del respaldo,
que son solo para su dueño: el relayer no podría leerlo. Se usa el servicio `migrate` porque tiene
el volumen y no recibe el `.env`.

`restore` comprueba el checksum y la integridad antes de tocar nada, migra la instantánea si es de
un esquema anterior, y guarda la base que había en `/data/relayer.db.pre-restore-<fecha>`, con su
`.sha256` (si estaba dañada, la aparta en `/data/relayer.db.damaged-<fecha>`). Cuando compruebes
que todo está en su sitio, borra del volumen lo que ya no haga falta:
la copia del respaldo y, más adelante, esa base anterior
(`docker compose exec -T relayer rm /data/<archivo>`).

Estos comandos, los de respaldar y los de restaurar, son los que corre el test de arranque en cada
push, tal cual están escritos aquí: saca un respaldo, emite una invitación, restaura y comprueba
que la base es la del respaldo. Un test compara este documento con lo que ejecuta.

**Restaurar es volver atrás.** La cadena no vuelve con la base, así que después hay que mirar lo
que pasó entre el respaldo y la restauración:

- **Los cupos** vuelven a los de aquel momento.
- **Las tareas** posteriores desaparecen del diario: un reintento con su `idempotency-key` ya no
  encuentra la tarea y la operación se ejecuta otra vez.
- **Las invitaciones emitidas después** dejan de existir (`404 INVITE_NOT_FOUND`): hay que emitir
  otras. **Las canjeadas después vuelven a constar como libres**, aunque su credencial ya esté en
  la cadena: quien conserve uno de esos códigos podría canjearlo para otra dirección. Hay que
  revocar los lotes que estaban en circulación (`invites revoke --batch …`) y emitirlos de nuevo.
- **La auditoría** es la de aquel momento: `audit verify --checkpoint` con un punto de control
  posterior falla, que es justo lo que debe pasar con una cadena más corta.
- **Un sobre que estaba en vuelo** al sacar el respaldo: al arrancar, el relayer le pregunta a la
  red qué pasó con él; si la red ya no lo recuerda, la tarea queda
  [en revisión](operations.md#runbook-una-tarea-en-revisión).
- **El índice de eventos** retoma desde su cursor; si quedó más atrás de lo que conserva el RPC,
  anota el [hueco](operations.md#huecos).
- **Los recibos firmados después** ya no constan, y siguen valiendo. Si la app los vuelve a pedir recibe
  otros, con el ledger de ese momento.
- **Los sobres cobrados después** siguen cobrados: lo dice la cadena. Si se repiten, la respuesta ya no
  lleva la transacción (`txHash: null`).

## Actualización

1. Lee las [notas de la versión](../README.md#notas-de-versión): variables que cambian y si trae migraciones.
2. Comprueba la imagen nueva antes de usarla: [`docs/build.md`](build.md).
3. Saca un [respaldo](#respaldo-y-restauración) y cópialo fuera.
4. Pon en `.env` la imagen nueva, por su digest, y cambia de versión con el relayer parado:

   ```bash
   docker compose stop relayer     # termina lo que tiene en la cola, hasta 100 s
   docker compose pull
   docker compose up -d            # corre `migrate` con la imagen nueva y después arranca `relayer`
   docker compose logs migrate     # qué migraciones aplicó
   curl -s http://127.0.0.1:8080/v1/health | jq '{ok, version}'
   docker compose exec -T relayer node dist/cli.js audit verify
   ```

Si hay migraciones, `migrate` guarda antes una instantánea en el volumen,
`/data/relayer.db.pre-migrate-v<versión>-<fecha>`, con su `.sha256`.

**Vuelta atrás.** Una base ya migrada no la abre la versión anterior: sale con código 1 y lo dice.
Para volver hay que restaurar esa instantánea con la imagen anterior, y se pierde lo que pasara
después de migrar (con las mismas consecuencias que cualquier restauración):

```bash
docker compose stop relayer
# en .env, RELAYER_IMAGE vuelve a ser la imagen anterior
docker compose run --rm migrate node dist/cli.js restore /data/relayer.db.pre-migrate-v<versión>-<fecha>
docker compose up -d
```

Este paso de una imagen a otra, con una base en uso, **no se ha probado** en CI: el test de
arranque parte siempre de una base vacía. Lo que sí tiene test es que una base de una versión
anterior migra con sus filas y que una más nueva que el código se rechaza.

**De la 0.3.1 a la 0.4.0** no hay nada que migrar: la 0.3.1 no tenía base y sus cupos vivían en
memoria. Es una instalación nueva, con volumen. Lo que cambia para quien la opera y para la app
está en las [notas de la versión](../README.md#notas-de-versión).

### De la 0.4.0 a la 0.5.0

La 0.5.0 **no trae migraciones**: una base de la 0.4.0 abre tal cual. Lo que hay que mirar:

- **Con el archivo de v1** el relayer hace lo de la 0.4.0. Si se usaba la bóveda, hay que
  encenderla: `VAULT_ENDPOINTS_ENABLED=true`. Sin eso, `/v1/vault/*` responde `404` y la pantalla
  de rendimiento de la app 0.4.0 deja "Mover fondos" en modo lectura.
- **La clave** se llama ahora `RELAYER_SIGNER_SECRET`. `RELAYER_ADMIN_SECRET` sigue valiendo, con
  un `warn` al arrancar (ver [Variables de entorno](#variables-de-entorno)).
- **La huella de los canjes.** La tarea de cada canje anota ahora el Governance contra el que se
  hizo, y con eso cambia la huella de la petición. Con la base de antes, un canje que se repite con
  la `idempotency-key` de una tarea aceptada antes de actualizar responde
  `422 IDEMPOTENCY_MISMATCH` mientras el diario la recuerde (`IDEMPOTENCY_TTL_MS`, 24 h desde que
  terminó). Pasadas esas 24 h, o con otra llave, el canje sigue su curso.
- **El relayer de v2 es otra instalación**, con su propia cuenta firmante (la del operador), su
  archivo de esquema 2 y su volumen: no se cambia el archivo de un relayer de v1 en marcha. Se
  recomienda, sin ser obligatorio, que empiece con **una base nueva**: con una que venga de la 0.4.0,
  sus canjes quedan "sin atribuir" en [`audit reconcile`](operations.md#conciliar-las-credenciales-v2),
  que sale con 3, y los canjes y las revocaciones que se repitan con una llave de antes responden
  `422 IDEMPOTENCY_MISMATCH` como arriba. Con una base nueva no pasa ninguna de las dos cosas.
- **Variables nuevas**, que solo usa el esquema 2: `CONSENT_HASHES` (sin ella el registro de
  comercios de v2 está apagado) y las llaves `registry` y `credentials` de `OPERATOR_KEYS`, para
  dar de alta territorios, dar de baja comercios y revocar credenciales
  ([Llaves del operador](operations.md#llaves-del-operador-y-sus-propósitos)).

Lo que cambia para la app y para quien opera está en las
[notas de la versión](../README.md#notas-de-versión). En Fly, el relayer de v2 va en
[su propia app](#el-relayer-de-v2-en-flyio-la-app-raiz-relayer-v2).

### De la 0.5.0 a la 0.6.0

La 0.6.0 **trae una migración**, la 0004: las tablas de los recibos y los cobros del pago diferido, y un
índice. No toca las filas que ya hay. Se ensayó el 27-dic-2026 contra testnet, con el código de las dos
versiones: la 0.6.0 abrió una base en uso y recordaba los canjes, los registros y la auditoría de antes,
y con la instantánea la 0.5.0 volvió a donde estaba. Lo que hay que mirar:

- **El respaldo, antes.** Una base ya migrada no la abre la 0.5.0. Volver es restaurar la instantánea que
  se guarda antes de migrar ([vuelta atrás](#actualización); [en Fly](#volver-a-la-050)).
- **Si no se va a usar el pago diferido**, no hay ninguna variable que tocar: con el archivo de v1, o sin
  `POCKET_DEPLOYMENT_FILE`, el relayer hace lo de la 0.5.0.
- **Para encenderlo**, con un despliegue de esquema 2: `POCKET_DEPLOYMENT_FILE` enciende el cobro de
  sobres, y `RECEIPT_SIGNING_SECRET`, una clave nueva que no firma nada más, los recibos
  ([cómo se crea](operations.md#los-recibos-del-pago-diferido-v2)).
- **El XLM de la cuenta firmante.** Paga la comisión de cada sobre que cobra: entre 0,008 y 0,013 XLM en
  testnet, medido en diciembre de 2026, según la renta que toque pagar en ese cobro. No hay cupo diario
  ([qué lo acota](threat-model.md#qué-lo-acota)).

En Fly los pasos están en [su apartado](#actualizar-la-app-de-la-050-a-la-060).

Para cambiar una variable basta editar `.env` y correr `docker compose up -d`, que vuelve a crear
el contenedor. `docker compose restart` **no** relee `.env`.

## Rotación de la llave del operador

Las llaves del operador firman la emisión y la revocación de invitaciones (las `invites`) y, con un
despliegue de esquema 2, el alta de territorios (las `registry`). Puede haber varias activas a la
vez (hasta 32). Para cambiar una de invitaciones sin cortar a nadie (una `registry` se cambia igual,
sin el paso 4: no deja códigos pendientes):

1. En la máquina del operador, crea la llave nueva: `node dist/cli.js invites keygen --out <archivo nuevo>`.
2. Añade su entrada pública a `OPERATOR_KEYS` **dejando la anterior como `active`**, y aplica el
   cambio (`docker compose up -d`). `curl -s http://127.0.0.1:8080/v1/health | jq .invites` debe
   seguir diciendo `enabled: true`.
3. El operador pasa a firmar con la nueva (`RAIZ_OPERATOR_KEY_ID` y `RAIZ_OPERATOR_SECRET_FILE`).
4. Espera a que los códigos de la anterior se canjeen o venzan
   (`invites list --issuer <id de la anterior> --status issued` vacío), o revócalos.
5. Solo entonces marca la anterior como `"status": "retired"` y aplica el cambio.

**Retirar una llave invalida sus códigos pendientes** (`410 INVITE_ISSUER_RETIRED`), y una llave
retirada no vuelve: si `OPERATOR_KEYS` la trae otra vez como activa, o con otra clave pública bajo
el mismo id, el relayer se niega a arrancar. Por eso el paso 5 va al final. No borres la entrada
de una llave retirada: mientras siga ahí, el arranque comprueba que nadie la reactiva.

Si la llave se filtró no hay que esperar a nada:
[si la llave del operador se compromete](operations.md#si-la-llave-del-operador-se-compromete).

## Detrás de un proxy: de dónde sale la IP del cliente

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

**Con Compose y un proxy en la misma máquina** (sin probar): el relayer no ve llegar las
peticiones desde `127.0.0.1`, sino desde la puerta de enlace de la red de Docker. Ese es el bloque
que va en `TRUSTED_PROXY_CIDRS`:

```bash
docker network inspect raiz-relayer_default --format '{{ (index .IPAM.Config 0).Subnet }}'
```

Si el bloque está mal no se abre ningún hueco: el relayer ignora la cabecera, lo avisa en el log
(«llegó la cabecera de IP…») y, mientras tanto, todos los clientes comparten cupo.

## Sin Compose

```bash
docker build -t raiz-relayer .
docker volume create raiz-relayer-data
# 1) Migrar: la primera vez, y en cada actualización que traiga migraciones.
docker run --rm -v raiz-relayer-data:/data raiz-relayer node dist/cli.js migrate
# 2) Arrancar, con el mismo volumen.
docker run --rm -p 8080:8080 -v raiz-relayer-data:/data -e NETWORK=testnet \
  -e RELAYER_SIGNER_SECRET="$(stellar keys show raiz-admin-signer)" raiz-relayer
```

La base vive en `/data/relayer.db`. Usa un volumen con nombre, no una carpeta compartida de red: ver
[Base de datos](#base-de-datos-sqlite). Sin el paso 1 el contenedor sale con código 1 y lo dice en
el log.

Para que alguien pueda obtener la credencial de residente hace falta además `OPERATOR_KEYS`, con
la clave pública del operador ([Invitaciones](operations.md#invitaciones)). Sin ella el relayer arranca y todo
lo demás funciona, pero no se emiten códigos y nadie puede canjear.

## Fly.io

> **Lo que sigue describe la app `raiz-relayer` de Fly, que corre la 0.3.1** contra los contratos
> v1 y no usa base de datos. Sirve a v1 y a la app 0.4.0 hasta que v1 se retire (22-ene-2027) y no
> se actualiza: desde que el estado va a SQLite hace falta un volumen, que ese `fly.toml` no
> declara. El relayer de v2 va en otra app, `raiz-relayer-v2`, con volumen:
> [más abajo](#el-relayer-de-v2-en-flyio-la-app-raiz-relayer-v2).

Fly.io (región `iad` — Ashburn; `bog` y `mia` están deprecadas en Fly y no admiten máquinas nuevas — `fly.toml` incluido):

```bash
fly launch --no-deploy            # usa el fly.toml existente; no crees Postgres ni Redis
fly secrets set NETWORK=testnet \
  RELAYER_ADMIN_SECRET="$(stellar keys show raiz-admin-signer)"
fly deploy --ha=false             # ← SIEMPRE con --ha=false
```

`raiz-admin-signer` es la identidad del firmante vigente de la cuenta admin (la cuenta sigue siendo
la de `deployments.admin`). Si el secret no puede firmar por esa cuenta la máquina no arranca: mira
`fly logs` (línea `fatal` con el motivo) y el [runbook de rotación](operations.md#runbook-rotación-de-la-clave-del-admin).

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
`fly secrets set FAUCET_PER_IP_DAILY=40`): ver [Límites y cupos](api.md#límites-y-cupos).

**Por qué una sola máquina:** el relayer mantiene **una cola serializada por cuenta firmante**. Hay
una única cuenta firmante y, por tanto, un único sequence number en la red. Con dos máquinas cada una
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

### El relayer de v2 en Fly.io: la app `raiz-relayer-v2`

**Ensayado el 16-dic-2026** en esta misma app, con unos contratos v2 de prueba y cuentas
desechables: la base se creó en el volumen, el relayer registró un territorio y diez comercios,
emitió una credencial con una invitación, y después de reiniciar la máquina seguía todo. La imagen
de ese ensayo la construyó Fly desde el commit `758148d`, no es la publicada. Desde el 17-dic-2026
sirve los contratos v2 de testnet con la 0.5.0 publicada. **Los pasos los da una persona**: ningún
workflow de este repositorio despliega en Fly.

Es la segunda app del plan del SOW 2 (sección 8): `raiz-relayer-v2`, con volumen y una sola
máquina, para el relayer de v2. La app `raiz-relayer` no se toca.

1. **Lo que tiene que estar antes.** El archivo de v2 en `config/deployments.v2.testnet.json`,
   dentro de la imagen que se va a desplegar ([esquema 2](#el-archivo-de-despliegue-deployments_file)):
   si el tag se hizo antes de que el archivo llegara, esa imagen no lo lleva y hace falta otra que
   sí. La clave de la cuenta del operador o de un firmante suyo, nunca la del admin. Las partes
   públicas de las llaves del operador (`OPERATOR_KEYS`) y, para registrar comercios, la lista
   `CONSENT_HASHES`.
2. **La app y el volumen**, en la región de la otra app:

   ```bash
   fly apps create raiz-relayer-v2
   fly volumes create raiz_relayer_data --app raiz-relayer-v2 --region iad --size 1
   ```

3. **Su configuración** es [`fly.v2.toml`](../fly.v2.toml): el `fly.toml` de este repositorio es el
   de la app de v1. Lo que cambia entre los dos es esto, con las llaves del operador de este
   despliegue:

   ```toml
   app = "raiz-relayer-v2"

   [env]
     DEPLOYMENTS_FILE = "config/deployments.v2.testnet.json"
     POCKET_DEPLOYMENT_FILE = "config/deployments.pocket.testnet.json"
     MIGRATE_ON_START = "true"
     OPERATOR_KEYS = '[{"id":"…","publicKey":"G…","purpose":"invites","status":"active"}]'
     CONSENT_HASHES = "<hash del manifiesto de consentimiento>"
     # El fly.toml de v1 la enciende para la app 0.4.0; en v2 va apagada, como pide el plan.
     VAULT_ENDPOINTS_ENABLED = "false"
     FAUCET_AMOUNT_STROOPS = "300000000"   # 30 USDC de prueba: con 20 no se abre un sobre de 26

   [mounts]
     source = "raiz_relayer_data"
     destination = "/data"
   ```

   `NETWORK`, `PORT`, `LOG_LEVEL`, la IP del cliente, el `kill_timeout`, `[http_service]` y el
   sondeo de `/v1/live` quedan como en el `fly.toml` de este repositorio.
4. **El secreto**, sin desplegar todavía. Entra por la entrada estándar, así que no queda en el
   historial del shell ni en la lista de procesos. Con la clave en una identidad de la CLI de Stellar:

   ```bash
   printf 'RELAYER_SIGNER_SECRET=%s\n' "$(stellar keys secret <identidad>)" \
     | fly secrets import --app raiz-relayer-v2 --stage
   ```

   `RECEIPT_SIGNING_SECRET`, la clave de los recibos del pago diferido, entra igual, con su propia
   identidad. Sin ella el relayer arranca y no firma recibos.
5. **El despliegue**, con la imagen publicada por su digest ([comprobarla antes](build.md)) y una
   sola máquina:

   ```bash
   fly deploy --config fly.v2.toml --image ghcr.io/juanwimmin/raiz-relayer@sha256:<digest> --ha=false
   ```

6. **La comprobación**: `curl -s https://raiz-relayer-v2.fly.dev/v1/health` tiene que decir
   `"deploymentsSchema": 2`, el `release` del despliegue de v2, `"signerAuthorized": true` y
   `"vaultEndpoints": false`. Después, `fly logs --app raiz-relayer-v2` sin líneas `fatal`.
7. **El faucet de v2** paga desde la cuenta del operador, con el activo de `asset`: hasta que esa
   cuenta tenga saldo, `/v1/health` dice `faucet.enabled: false`. Se fondea con el
   [runbook de re-fondeo](operations.md#runbook-re-fondear-el-faucet), que no requiere ninguna clave del
   proyecto. Ese runbook está escrito para la cuenta admin de v1 y el USDC de Blend: para v2, el
   destino del pago es la cuenta del operador y el activo, el de `asset`. La primera vez hay un camino
   más corto, probado en el ensayo: la cuenta del operador pide ella misma el faucet de Blend, que le
   crea la línea de confianza y le da 1 000 USDC. Solo se puede una vez por cuenta.

#### Actualizar la app de la 0.5.0 a la 0.6.0

1. **Un respaldo, fuera de la máquina.** El que se guarda solo, antes de migrar, se queda en el volumen.
   Los límites de memoria son porque la máquina tiene 256 MB y el relayer sigue corriendo al lado:

   ```bash
   fly ssh console --app raiz-relayer-v2 --user node \
     -C "node --max-semi-space-size=1 --max-old-space-size=64 /app/dist/cli.js backup --db /data/relayer.db /data/antes-0.6.0.snapshot"
   fly ssh sftp get /data/antes-0.6.0.snapshot --app raiz-relayer-v2
   fly ssh sftp get /data/antes-0.6.0.snapshot.sha256 --app raiz-relayer-v2
   sha256sum -c antes-0.6.0.snapshot.sha256
   ```

2. **La clave de los recibos**, nueva y con su propia identidad, como en el paso 4.
3. **El despliegue**, como en el paso 5, con el digest de la 0.6.0. La base se migra al arrancar.
4. **La comprobación**: `/v1/health` tiene que decir `"version": "0.6.0"` y, en `pocket`, el contrato de
   [`config/deployments.pocket.testnet.json`](../config/deployments.pocket.testnet.json) y la clave
   pública de los recibos.

#### Volver a la 0.5.0

La 0.5.0 no abre la base ya migrada, y `restore` se niega si el relayer la tiene abierta. En Fly se
restaura en la misma máquina, con la imagen anterior y sin arrancar el relayer. Se pierde lo que pasara
después de migrar, y mientras tanto no hay servicio:

```bash
IMAGEN=ghcr.io/juanwimmin/raiz-relayer@sha256:<digest de la 0.5.0>
fly machine list --app raiz-relayer-v2                       # el id de la máquina
fly machine update <id> --app raiz-relayer-v2 --image "$IMAGEN" --command "sleep infinity" --skip-health-checks
fly ssh console --app raiz-relayer-v2 -C "ls /data"          # el nombre de la instantánea
fly ssh console --app raiz-relayer-v2 --user node \
  -C "node /app/dist/cli.js restore --db /data/relayer.db /data/relayer.db.pre-migrate-v3-<fecha>"
git checkout v0.5.0                                          # su fly.v2.toml
fly deploy --config fly.v2.toml --image "$IMAGEN" --ha=false # deja otra vez el comando de la imagen
```

Se ensayó la restauración con el código de la 0.5.0, en un equipo. La secuencia en Fly **no se ha
probado**: las órdenes y sus opciones se miraron en `flyctl` 0.5.29.

Lo que exige el relayer en Fly, con cualquier versión desde la 0.4.0:

- **Volumen.** La base necesita uno, montado en `/data`:

  ```toml
  [mounts]
    source = "raiz_relayer_data"
    destination = "/data"
  ```

  Un volumen de Fly vive en un solo servidor y se monta en una sola máquina. Fly saca una
  instantánea diaria y la conserva cinco días por defecto; su propia documentación dice que no sea
  el único respaldo. El de `raiz-relayer backup` sigue haciendo falta.
- **Una sola máquina.** `fly deploy --ha=false`, siempre. Con dos máquinas habría dos volúmenes y
  dos bases que no se ven entre sí, además de la secuencia pisada.
- **Migración al arrancar.** El `release_command` de Fly corre en una máquina temporal **sin
  volúmenes**, así que no puede migrar la base. En Fly va `MIGRATE_ON_START = "true"` en `[env]`:
  el relayer migra al arrancar, con su instantánea previa en el volumen.
- **El dueño del volumen.** La imagen corre como el usuario `node`, y Fly monta el volumen a su
  nombre (`uid: 1000`, en `fly logs`): comprobado el 16-dic-2026 con un volumen recién creado. Si no
  pudiera abrir la base, el relayer saldría con código 1 y lo diría.
- **`OPERATOR_KEYS`** puede ir en `[env]`, entre comillas simples: son claves públicas.
- **La IP del cliente**, el `kill_timeout` y el sondeo de `/v1/live` son los del `fly.toml` de
  este repositorio.
