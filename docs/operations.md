# Operación de raiz-relayer

> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**

Lo que necesita quien lleva el relayer día a día: cómo decide qué pasó con cada transacción, cómo
se emiten y se auditan las invitaciones, qué llave firma qué, cómo se da de alta un territorio en
v2, cómo se lee el índice de eventos, cómo se concilian las credenciales de v2, cómo se firman los
recibos del pago diferido y qué hacer cuando algo se tuerce. Ponerlo en marcha, respaldarlo y actualizarlo está en
[`docs/deployment.md`](deployment.md).

Qué mirar a diario, sin entrar en la máquina (`GET /v1/health`):

| Campo | Lo normal | Si no |
|---|---|---|
| `ok` | `true`, con `200` | `503` con `ok: false`: el RPC o Horizon de testnet no responden. El motivo va en `error.details.reason` |
| `protocolVerified` | `true` | `false`: testnet estrenó un protocolo que esta versión no ha comprobado. Toca correr [la sonda](../README.md#tests) |
| `signerAuthorized` | `true` | `false`: la clave del relayer ya no puede firmar por la cuenta firmante (`signerAccount`: el admin en v1, el operador en v2). [Rotación de la clave del admin](#runbook-rotación-de-la-clave-del-admin) en v1; [rotar la cuenta del operador](#runbook-rotar-la-cuenta-del-operador-v2) en v2 |
| `faucet.enabled` | `true` | `false`: la cuenta firmante se quedó sin el activo del faucet (`faucet.signerAssetStroops`). [Re-fondear el faucet](#runbook-re-fondear-el-faucet) |
| `jobs.needsReview` | `0` | [Una tarea en revisión](#runbook-una-tarea-en-revisión) |
| `events.gaps` | no crece | [Huecos](#huecos) |
| `audit.count` y `audit.head` | — | Guárdalos fuera de vez en cuando: son el [punto de control](#auditoría) |

Lo que `/v1/health` no dice es cuánto XLM le queda a la cuenta firmante para las comisiones. Míralo en
un explorador, con la dirección de `signerAccount`: sin XLM falla todo lo que firma.

Los comandos de `raiz-relayer` (`migrate`, `backup`, `restore`, `jobs`, `audit`, `invites`) están
descritos en [Comandos](deployment.md#comandos).

## Diario de tareas

Cada operación que pasa la validación y los preflights se escribe en la base **antes** de firmar
nada, y cada sobre firmado, **antes** de enviarse. Con eso el relayer puede contestar, también
después de que lo maten, a la única pregunta que importa: ¿esta operación se aplicó en la cadena?

- **`jobs`**: una fila por operación aceptada, creada en la misma transacción que consume sus
  cupos. Guarda el tipo de operación, su `idempotency-key` (si vino), el hash del body, el resultado
  o el error, y hasta cuándo responde por su key.
- **`job_attempts`**: una fila por sobre firmado, con su hash, el sobre, su número de secuencia, su
  `maxTime` y lo que pasó con él. **En toda la base solo puede haber un sobre sin resultado** (lo
  impide un índice único): la cuenta firmante tiene un solo número de secuencia, y firmar otro sobre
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
recibirlo: un `ERROR` en el primer envío) o `unknown`. Algunas respuestas del envío no cuentan
como rechazo, aunque lleguen en el primero. Unas son `txBadSeq`, `txTooLate` y `txInsufficientFee`:
es lo que puede recibir una segunda entrega de un sobre que ya entró (un balanceador o un proveedor
de RPC que repite el POST), porque stellar-core mira el límite de su cola y el `maxTime` del sobre
antes que la secuencia. La otra es cualquier estado que no sea `ERROR` ni uno de los que conoce el
SDK. Con ellas se pregunta por el hash, como tras un reenvío. Si el sobre de verdad no entró (la red
estaba congestionada, o su `maxTime` ya había pasado), la petición acaba en `TX_TIMEOUT` con su hash,
y el reintento con la misma llave recibe lo que pasó en la cadena. Si el sobre caducó sin entrar, el
relayer lo prueba en segundo plano, cierra la tarea con `TX_EXPIRED` y su llave queda libre: un
reintento que llega después hace la operación con otro sobre; uno que llega antes espera esa prueba
y recibe `TX_EXPIRED`, y es el siguiente el que la hace. Las tareas terminadas se borran del diario
cuando vence su plazo, con sus sobres; las abiertas y las que esperan revisión no se borran nunca.

### Cómo se decide qué pasó con un sobre

El relayer le pregunta a la red por el hash (`getTransaction`). «No se aplicó» solo se anota **con
prueba**:

1. La red dice que se aplicó, bien o con fallo: es definitivo.
2. No lo conoce y el último ledger cerró **antes** del `maxTime` del sobre: todavía puede aplicarse.
   Se reenvía **el mismo sobre** —la red lo aplica como mucho una vez— y se sigue preguntando.
   La excepción es el sobre de un canje cuya invitación ya no se puede canjear (la revocaron, o se
   retiró la llave que la emitió): ese no se reenvía, solo se pregunta por él.
3. No lo conoce, el último ledger cerró **después** de `maxTime` y la historia que conserva ese RPC
   cubre toda la vida del sobre, con una hora de margen: caducó sin aplicarse (`TX_EXPIRED`).
4. No lo conoce pero su historia no llega tan atrás (el relayer estuvo caído más que la retención
   del RPC —7 días en el RPC público de testnet, según [la sonda](../README.md#tests)—, o el RPC acaba de
   arrancar): se lee la secuencia de la cuenta, en un ledger igual o posterior al que probó el
   vencimiento. Si es menor que la del sobre, esa secuencia nunca se gastó: caducó. Si no, se le
   pregunta a Horizon por el hash.
5. Si Horizon tampoco lo conoce, no hay forma de saberlo: la tarea queda en `needs_review`
   (`TX_OUTCOME_UNKNOWN`). No se reintenta sola; la cierra una persona
   ([runbook](#runbook-una-tarea-en-revisión)).

La hora del último ledger sale de la propia respuesta de `getTransaction` o, si falta, de
`getHealth`. Nunca de `getLatestLedger`: ahí el SDK decodifica el ledger, y un protocolo nuevo lo
rompe ([incidente](evidencia/incidente_health_protocolo30.md)). El envío tampoco lo usa ya.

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
- **`jobs settle` solo cierra tareas en `needs_review`**: una tarea que se queda en `in_flight`
  porque la consulta por su sobre falla siempre no tiene cierre manual, y mientras tanto el relayer
  no firma ningún sobre más.
- **La regla 3 supone que el reloj de la máquina no va más de una hora por delante del de la red**
  en el momento de firmar: compara la historia del RPC (reloj de la red) con el momento en que se
  firmó el sobre (reloj de la máquina). Con un reloj más adelantado que eso **y** el relayer caído
  casi tanto como la retención del RPC, podría dar por caducado un sobre que sí se aplicó. Mantén la
  hora de la máquina sincronizada (NTP).
- **Un rechazo en el primer envío se cree, salvo `txBadSeq`, `txTooLate` y `txInsufficientFee`.**
  stellar-core da otras respuestas antes de mirar la secuencia, y casi todas dependen solo del
  sobre. Las que dependen de la configuración de la red (los límites y los precios de los recursos
  de Soroban, las claves congeladas) solo engañarían si una actualización de la red la cambiara
  entre dos entregas del mismo POST: el relayer tomaría por rechazo la respuesta a la segunda, y un
  reintento con la misma llave firmaría otro sobre. Los precios cuentan porque el relayer declara
  como `resourceFee` justo lo que dio la simulación: si la tarifa sube, se queda corto y la red
  contesta `txSorobanInvalid`.
- **Un nodo rezagado también puede contestar un rechazo falso.** Si la segunda entrega del mismo
  POST va a un nodo que aún no ha aplicado los últimos ledgers (un failover del proveedor de RPC), y
  en esos ledgers cambió el saldo o los firmantes de la cuenta firmante, ese nodo valida con el estado
  anterior y puede contestar `txInsufficientBalance` o `txBadAuth` a un sobre que otro nodo ya
  aceptó. La red da esas respuestas después de mirar la secuencia, así que el relayer se las cree,
  y un reintento con la misma llave firmaría otro sobre.
- **Un reloj atrasado no se ve como tal.** stellar-core no admite un sobre cuyo `maxTime` quede a
  menos de dos ledgers de su hora (10 s, con ledgers de 5 s). Si la hora de la máquina va por detrás
  de la de la red más que `TX_TIMEOUT_SECONDS` menos ese margen (unos 20 s con los valores por
  defecto), cada sobre nace caducado y la red contesta `txTooLate`. Como esa respuesta no prueba
  nada, el relayer espera a probar que el sobre caducó, y las peticiones acaban en `TX_TIMEOUT` o
  `TX_EXPIRED` sin aplicarse nunca. El log lo dice: `send: ERROR` con `txTooLate` y, después,
  `poll: la transacción expiró sin aplicarse`. Detrás pueden salir
  `submit: reconstruyendo con secuencia fresca` y `submit: firmada`: ese segundo sobre se firma
  pero no sale, porque el diario no lo admite mientras el primero siga pendiente, y la petición
  responde `503 TX_TIMEOUT` con el hash del primero. Mantén la hora sincronizada (NTP).
- **Con la cola del nodo llena, las peticiones hacen fila.** Un `txInsufficientFee` no prueba nada,
  así que la petición espera a que su sobre caduque: unos 36 s con `TX_TIMEOUT_SECONDS` en 30 (ese
  tiempo, más un ledger y una consulta). La cola del relayer atiende las peticiones de una en una,
  y mientras dure la congestión cada una tarda eso: con `QUEUE_CAP` en 20, la última en entrar
  espera más de diez minutos. Bajar `TX_TIMEOUT_SECONDS` acorta la espera, hasta 20 s, el mínimo
  que admite el relayer. El margen de dos ledgers del punto anterior corre desde que se construye
  el sobre, que es antes de simularlo, hasta que llega al nodo: con 10 s el sobre llegaría caducado
  en cuanto tardara un segundo, y con 20 s le quedan unos 10 s. Con el mínimo, una simulación lenta
  basta para un `txTooLate`: una sola que agote `RPC_REQUEST_TIMEOUT_MS` (15 s por defecto) se come
  ese margen, aunque los relojes estén en hora. Es seguro por
  [TM-DUR-05](threat-model.md#durabilidad): ese `txTooLate` no se toma por rechazo y no sale otro
  sobre mientras el primero pueda aplicarse; pero la petición espera a que su sobre caduque y acaba
  sin aplicarse.
- **La base no recuerda de qué red ni de qué cuenta es.** No reutilices un archivo de base en un
  despliegue con otra cuenta firmante u otra red. Pasar de un despliegue v1 a uno v2 es cambiar de
  cuenta firmante.
- **Protege de la muerte del proceso, no de perder el disco.** Lo confirmado sobrevive a un
  `SIGKILL` (hay un test que mata el proceso de verdad); si se pierde el volumen, se pierde el
  diario, y con él la memoria de qué se firmó.

## Invitaciones

Desde la 0.4.0 la credencial de residente se emite solo a quien trae un **código de invitación**.
Los códigos los emite el **operador** —quien lleva el padrón de un territorio— desde su propia
máquina y con una llave que el relayer no tiene: el relayer guarda la clave pública y verifica
firmas.

De un código, el relayer guarda su hash y nada más. El código en claro existe en dos sitios: la
pantalla del operador en el momento de emitirlo, una sola vez, y el papel o el mensaje con el que
llega a la persona.

El formato del código, su símbolo de control y los vectores de referencia están en
[`docs/invite-code.md`](invite-code.md).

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
export RAIZ_OPERATOR_AUDIENCE=testnet:GBLS7PL5…        # red y cuenta firmante del despliegue (en v2, el operador)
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
- **La audiencia la escribes tú.** Es `<red>:<cuenta firmante>` del despliegue que esperas (el
  `admin` de un archivo de despliegue v1, el `operator` de uno v2; en `/v1/health`,
  `signerAccount`), y `/v1/health` sirve para compararla, no para copiarla a ciegas de una URL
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
- **`revoke`** pide un solo selector. Con un canje en curso, depende de hasta dónde llegó ese
  canje. Si todavía no firmó su sobre, se detiene ahí: responde `410 INVITE_REVOKED` y la invitación
  queda revocada. Una vez firmado el sobre, el canje no se puede cortar —el sobre puede estar ya en
  la red—: la invitación queda canjeada si se aplica y revocada si no. Lo que el relayer deja de
  hacer es reenviar ese sobre por su cuenta cuando [recupera](#diario-de-tareas) una tarea que
  quedó a medias: solo comprueba si se aplicó y, si no, espera a que caduque.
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
   (`410 INVITE_ISSUER_RETIRED`). Tampoco el que tenía un canje a medias: si ese canje no había
   firmado nada, el reinicio lo aborta; si dejó un sobre firmado, el relayer ya no lo reenvía, solo
   comprueba si se aplicó y espera a que caduque. Queda un caso: una vez firmado el sobre, el canje
   no se puede cortar, y si ese sobre ya había salido a la red antes del reinicio puede aplicarse.
2. Con la llave nueva, revoca lo que dejó la vieja: `invites revoke --issuer <id de la vieja>`.
3. Revisa qué se hizo con ella: `invites list --issuer <id de la vieja>` y `audit tail`.

Una llave retirada no vuelve: si `OPERATOR_KEYS` la trae otra vez como activa, o con otra clave
pública bajo el mismo id, el relayer se niega a arrancar. Lo que ya se canjeó con sus códigos no
se deshace al retirarla: el contrato v1 no tiene forma de retirar una credencial. Con v2, cada
credencial que se emitió con esos códigos se puede revocar una a una
([Revocar una credencial](#revocar-una-credencial-v2)); `invites list --issuer <id de la vieja>
--status redeemed` dice cuáles son.

Cambiar de llave sin que se haya filtrado, y sin invalidar los códigos que ya están repartidos,
es otro procedimiento: [rotación de la llave del operador](deployment.md#rotación-de-la-llave-del-operador).

### Auditoría

La tabla `audit_events` solo admite inserciones —tres triggers abortan cualquier `UPDATE`, `DELETE`
o reemplazo de una fila— y cada fila encadena la anterior:
`hash = SHA-256(hash anterior || JSON canónico de la fila)`.

| Se registra | Con qué |
|---|---|
| Alta y retiro de una llave del operador | el id de la llave; en el alta, su clave pública |
| Emisión de un lote | la llave que firmó, el lote, cuántos códigos, el territorio y el vencimiento |
| Revocación | la llave que firmó, el selector y qué invitaciones cambió. Con `--ids`, siempre; con los otros selectores, si esa lista no cabe (más de 2 000 caracteres, ya resumida en rangos), solo cuántas fueron: cada invitación guarda quién la revocó y cuándo |
| Reserva, canje y liberación de una invitación | la invitación y su tarea; en el canje, la dirección, la transacción y, desde la 0.5.0, el Governance contra el que se emitió la credencial (`contract`, de la tarea; `null` en una tarea aceptada antes) |
| Rechazo de un código que existe (revocado, vencido, ya canjeado…) | la invitación y el motivo; **no** la dirección que lo intentó |
| Petición de operador rechazada | solo si nombra una llave que consta, y hasta 20 por llave y hora; también con una llave de otro propósito |
| Alta de un territorio aceptada (`territory.registration_accepted`, v2) | la llave que firmó, la petición, el territorio y su tarea; **no** el nombre, que queda en la tarea y en la cadena |
| Registro de un comercio aceptado (`merchant.registration_accepted`, v2) | `client` como actor, la petición, la dirección del comercio, su territorio, el hash del consentimiento y la tarea; **nunca** el nombre ni las coordenadas |
| Baja de un comercio aceptada (`merchant.deregistration_accepted`, v2) | la llave que firmó, la petición, la dirección del comercio y la tarea |
| Revocación de una credencial aceptada (`credential.revocation_accepted`, v2) | la llave que firmó, la petición, el residente (en el sujeto), el territorio de su credencial y la tarea |
| Revocación de una credencial aplicada (`credential.revoked`, v2) | el residente, el territorio, cuándo se emitió la credencial, la tarea, la transacción (hash y ledger) y, desde la 0.5.0, el Governance contra el que se hizo (`contract`, de la tarea). La escribe el relayer cuando la tarea termina bien, la cierre quien la cierre |
| Cierre manual de una tarea (`jobs settle`) | la tarea, su hash y lo que se decidió |

Los intentos con códigos mal formados o que nadie emitió **no** dejan evento: solo se cuentan
(`invites.rejected` en `/v1/health`), para que desde fuera no se pueda inflar la tabla. El sujeto
de un evento es el id de una invitación, de un lote, de una llave, de una tarea o de un territorio,
o la dirección de un comercio o de una credencial (`credential:G…`); nunca un código ni su hash. Un
evento de registro o de baja de un comercio dice que se aceptó y se puso en la cola, no que se
aplicó: lo que pasó en la cadena lo dice su tarea (`jobs list`).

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
- **Revocar una invitación no retira la credencial que emitió.** `invites revoke` actúa sobre
  códigos sin canjear. Con v1 una credencial emitida no se retira, y una dirección solo puede ser
  residente una vez y de un solo territorio; eso lo impone el contrato. Con v2 el operador puede
  revocar la credencial misma, con otra ruta y otra llave
  ([Revocar una credencial](#revocar-una-credencial-v2)); la dirección sigue teniendo como mucho una
  credencial a la vez, de un solo territorio, y después de revocada puede recibir otra con otro
  código.
- **No limita al operador.** Quien tiene la clave secreta de una llave activa emite los códigos que
  quiera. La auditoría lo deja escrito; no lo impide. El techo es `RATE_MINT_DAILY`, las
  credenciales que el relayer emite en un día.
- **Una jornada de inscripción necesita subir el cupo.** Con los valores por defecto se emiten 20
  credenciales al día: sube `RATE_MINT_DAILY` antes. Los canjes que salen bien no gastan el cupo de
  rechazos por IP, así que muchas personas detrás de la misma red no se bloquean entre sí. Diez
  canjes rechazados en una hora desde esa red —códigos vencidos, revocados o ya usados; un error de
  tecleo no cuenta— sí la dejan sin poder canjear hasta que pase la hora o den las 00:00 UTC
  ([Límites y cupos](api.md#límites-y-cupos)).

## Llaves del operador y sus propósitos

Cada petición del operador va firmada con una llave de `OPERATOR_KEYS`, y cada llave tiene un
**propósito**: el grupo de rutas en el que sirve. Una llave no sirve en las rutas de otro
propósito: responden `401`, como sin firma, y el motivo (`wrong_purpose`) queda en el log y en la
[auditoría](#auditoría).

| Propósito | Para qué | Rutas |
|---|---|---|
| `invites` | Emitir, consultar y revocar invitaciones | `POST /v1/operator/invites`, `GET /v1/operator/invites`, `POST /v1/operator/invites/revoke` |
| `registry` | El registro del Pool de v2: dar de alta territorios y dar de baja comercios | `POST /v1/operator/territories` y `POST /v1/operator/merchants/deregister` (solo con un despliegue de esquema 2) |
| `credentials` | Revocar credenciales de residente de v2 | `POST /v1/operator/credentials/revoke` (solo con un despliegue de esquema 2) |

Se declaran todas en la misma variable, una entrada por llave:

```bash
OPERATOR_KEYS='[
  {"id":"op-2026-12","publicKey":"G…invitaciones","purpose":"invites","status":"active"},
  {"id":"op-registro-2026-12","publicKey":"G…registro","purpose":"registry","status":"active"},
  {"id":"op-credenciales-2026-12","publicKey":"G…credenciales","purpose":"credentials","status":"active"}
]'
```

- **Un par de claves por propósito.** El relayer no arranca si dos entradas llevan la misma clave
  pública, ni si un id que ya consta cambia de propósito: la llave de invitaciones no se puede
  "ampliar" a registro.
- **Cómo se crea una llave `registry`.** Igual que una de invitaciones, con otro archivo y otro id:
  `node dist/cli.js invites keygen --out ~/raiz-registro.secret --key-id op-registro-2026-12`.
  `keygen` imprime la entrada con `"purpose": "invites"`; antes de ponerla en `OPERATOR_KEYS`,
  cámbialo por `"registry"`. El propósito lo decide la entrada del relayer, no el par de claves. Una
  llave `credentials` se crea igual (`--out ~/raiz-credenciales.secret --key-id
  op-credenciales-2026-12`, y `"credentials"` en la entrada).
- **Retirar y comprometer** funcionan igual que con las de invitaciones
  ([si la llave del operador se compromete](#si-la-llave-del-operador-se-compromete)): una llave
  retirada no vuelve. Retirar una llave `registry` no deshace los territorios que dio de alta ni
  devuelve los comercios que dio de baja, ni retirar una `credentials` las revocaciones que hizo.
- `invites.enabled` en `/v1/health` habla solo de las llaves `invites`. La audiencia
  (`invites.audience`) es la misma para todas las rutas firmadas.

## Dar de alta un territorio (v2)

Con un despliegue de esquema 2, cada territorio se da de alta en el Pool antes de registrar nada en
él: un comercio de un territorio que no existe lo rechaza el Pool (`TerritoryNotFound`). El alta la
firma una llave `registry` ([arriba](#llaves-del-operador-y-sus-propósitos)), y el relayer la envía
a la cadena como `Pool.register_territory(id, name)`, firmada por la cuenta del operador. Con el
esquema 1 la ruta no existe (`404`).

**El identificador** sale de un *slug*, el nombre corto del territorio en minúsculas y con guiones,
por la convención del plan del SOW 2 (4.6): `territoryId = SHA-256("raiz/territory/<slug>")`, en
hex de 64 caracteres en minúsculas. El de la demo es `la-candelaria`.

```bash
printf '%s' 'raiz/territory/la-candelaria' | sha256sum
# 32371b845c1dfcd76314af492b3ac3690b86f06978f354708891982fbc1571c8
```

`printf '%s'`, y no `echo`, que añadiría un salto de línea al final y daría otro hash. El **nombre**
es el que se verá: de 2 a 40 caracteres, tal cual (no se recortan espacios). Es público: queda en
la cadena.

**Enviar el alta.** Todavía no hay una orden del CLI para esto. Desde el mismo clon donde corre el
CLI (`npm ci && npm run build`), y con las variables de la
[puesta en marcha](#puesta-en-marcha-una-vez) apuntando a la llave `registry`:

```bash
export RAIZ_OPERATOR_KEY_ID=op-registro-2026-12
export RAIZ_OPERATOR_SECRET_FILE=~/raiz-registro.secret
node --input-type=module -e '
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { signOperatorRequest } from "./dist/operator/auth.js";
const [slug, name] = process.argv.slice(1);
const territoryId = createHash("sha256").update(`raiz/territory/${slug}`).digest("hex");
const body = JSON.stringify({ territoryId, name });
const path = "/v1/operator/territories";
const keypair = Keypair.fromSecret(readFileSync(process.env.RAIZ_OPERATOR_SECRET_FILE, "utf8").trim());
const headers = signOperatorRequest(keypair, {
  keyId: process.env.RAIZ_OPERATOR_KEY_ID, audience: process.env.RAIZ_OPERATOR_AUDIENCE,
  method: "POST", path, body: Buffer.from(body, "utf8"),
});
const res = await fetch(process.env.RAIZ_RELAYER_URL + path, {
  method: "POST", headers: { ...headers, "content-type": "application/json" }, body, redirect: "error",
});
console.log(res.status, await res.text());
' la-candelaria 'La Candelaria'
# 200 {"ok":true,"txHash":"…","ledger":…,"territory":{"id":"32371b84…71c8","name":"La Candelaria"}}
```

Cada ejecución firma de nuevo (otro nonce), así que repetirla es seguro:

- **`200`**: alta hecha. Si la respuesta anterior se perdió, el reenvío devuelve la misma, con el
  mismo `txHash`: el [diario](#diario-de-tareas) recuerda el alta por el territorio y su nombre.
- **`409 TERRITORY_EXISTS`**: el territorio **ya estaba** registrado —por un envío anterior cuya
  respuesta no llegó, o por alguien antes—. No hay que hacer nada más. Si se registró con otro
  nombre, sigue con ese: el Pool no lo cambia.
- **`503 TX_TIMEOUT`** con `details.txHash`: el sobre está en vuelo. Repite al cabo de unos
  segundos; el relayer no firma otro mientras no sepa qué pasó con ese.
- **`401`**: la llave no es `registry`, no está activa, la audiencia no es la del relayer o el reloj
  de la máquina se desvió más de 120 s.
- **`400 VALIDATION_ERROR`**: el id no es hex de 64 caracteres en minúsculas, o el nombre no cumple
  las reglas.

Cada alta aceptada deja en la [auditoría](#auditoría) un evento `territory.registration_accepted`,
con la llave, la petición, el territorio y la tarea.

## Dar de baja un comercio (v2)

Con un despliegue de esquema 2 un comercio sale del Pool de dos maneras:

- **Lo pide el propio comercio**, desde la app: su billetera firma `deregister_merchant` con el
  comercio como `caller`. Esa baja no pasa por el relayer, y aquí no hay nada que hacer.
- **Lo decide el operador**: con una petición firmada por una llave `registry`
  ([arriba](#llaves-del-operador-y-sus-propósitos)) a `POST /v1/operator/merchants/deregister`.
  El relayer la envía como `Pool.deregister_merchant(caller, merchant)`, con `caller` = la cuenta
  del operador, y el Pool emite `merchant_removed` con `by_merchant: false`. Con el esquema 1 la ruta
  no existe (`404`).

Un comercio dado de baja puede registrarse otra vez con `POST /v1/register-merchant`. Es también
la forma de cambiar sus datos: el Pool no sobrescribe un comercio que existe.

**Enviar la baja.** Todavía no hay una orden del CLI para esto. Como en el
[alta de un territorio](#dar-de-alta-un-territorio-v2), desde el clon donde corre el CLI y con las
variables de la [puesta en marcha](#puesta-en-marcha-una-vez) apuntando a la llave `registry`:

```bash
export RAIZ_OPERATOR_KEY_ID=op-registro-2026-12
export RAIZ_OPERATOR_SECRET_FILE=~/raiz-registro.secret
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { signOperatorRequest } from "./dist/operator/auth.js";
const [merchant] = process.argv.slice(1);
const body = JSON.stringify({ merchant });
const path = "/v1/operator/merchants/deregister";
const keypair = Keypair.fromSecret(readFileSync(process.env.RAIZ_OPERATOR_SECRET_FILE, "utf8").trim());
const headers = signOperatorRequest(keypair, {
  keyId: process.env.RAIZ_OPERATOR_KEY_ID, audience: process.env.RAIZ_OPERATOR_AUDIENCE,
  method: "POST", path, body: Buffer.from(body, "utf8"),
});
const res = await fetch(process.env.RAIZ_RELAYER_URL + path, {
  method: "POST", headers: { ...headers, "content-type": "application/json" }, body, redirect: "error",
});
console.log(res.status, await res.text());
' GABC…comercio
# 200 {"ok":true,"txHash":"…","ledger":…,"merchant":{"address":"GABC…comercio"}}
```

Cada ejecución firma de nuevo (otro nonce), así que repetirla es seguro:

- **`200`**: baja hecha.
- **`404 MERCHANT_NOT_FOUND`**: el comercio **no está** en el Pool: ya se había dado de baja —por un
  envío anterior cuya respuesta no llegó, o por el propio comercio— o nunca se registró. No hay que
  hacer nada más. Antes de responder así no se firma nada.
- **`503 TX_TIMEOUT`**: un sobre está en vuelo. Repite al cabo de unos segundos; el relayer no firma
  otro mientras no sepa qué pasó con ese. Si era esta misma baja y se aplicó, la repetición responde
  `404`.
- **`401`**: la llave no es `registry`, no está activa, la audiencia no es la del relayer o el reloj
  de la máquina se desvió más de 120 s.
- **`400 VALIDATION_ERROR`**: el cuerpo no es `{ "merchant": "G…|C…" }`.
- **`422 CONTRACT_ERROR`** con `details.name` `Unauthorized`: la cuenta con la que firma el relayer
  ya no es la del operador del Pool (por ejemplo, tras [rotar la cuenta del operador](#runbook-rotar-la-cuenta-del-operador-v2)
  sin actualizar el relayer).

La ruta no lee la cabecera `idempotency-key` ni guarda una llave: cada petición es una baja nueva, y
la que llega cuando el comercio ya no está responde `404`
([por qué](api.md#post-v1operatormerchantsderegister--poolderegister_merchantcaller-merchant-esquema-2)).
Cada baja aceptada deja en la [auditoría](#auditoría) un evento `merchant.deregistration_accepted`,
con la llave, la petición, el comercio y la tarea. Si dos bajas del mismo comercio se aceptaron a
la vez, quedan dos eventos y una sola baja en la cadena: la otra tarea termina en `404`.

## Revocar una credencial (v2)

Con un despliegue de esquema 2, el canje de una invitación emite la credencial con
`Governance.issue_credential(issuer, resident, territory_id)`, firmada por la cuenta del operador, y
el operador puede revocarla después con `POST /v1/operator/credentials/revoke`, que el relayer
envía como `Governance.revoke_credential(issuer, resident)`. Governance solo deja emitir y revocar a
la **autoridad del territorio**: su admin propio, si le asignó uno, y si no, el operador. El relayer
firma con la cuenta del operador, así que emite y revoca en los territorios sin admin propio. Con
el esquema 1 no hay revocación: la ruta no existe (`404`) y Governance de v1 no tiene forma de
retirar una credencial.

**Antes de repartir códigos de un territorio, dalo de alta** ([arriba](#dar-de-alta-un-territorio-v2)).
Governance no conoce el Pool: el relayer lo comprueba antes de emitir, y el canje de un código cuyo
territorio no existe responde `404 TERRITORY_NOT_FOUND` sin gastar el código. Dos respuestas más
del canje que hablan del territorio o del relayer, no del código, y tampoco lo gastan:

- `403 NOT_ISSUING_AUTHORITY` con `details.reason: "territory_admin"`: el territorio tiene admin
  propio, y ahí emite y revoca él, con su cuenta.
- `403 NOT_ISSUING_AUTHORITY` con `"operator_changed"`: el operador de Governance ya no es la cuenta
  del relayer (lo cambió el admin con `set_operator`, o el relayer firma con otra cuenta). Queda
  además un error en el log, `el operador de Governance ya no es la cuenta del relayer…`, con las
  dos cuentas, y no se emite ni se revoca nada hasta corregirlo
  ([rotar la cuenta del operador](#runbook-rotar-la-cuenta-del-operador-v2)).

**Revocar.** La firma una llave `credentials` ([arriba](#llaves-del-operador-y-sus-propósitos)).
Todavía no hay una orden del CLI: como en el alta de un territorio, desde el clon donde corre el
CLI y con las variables de la [puesta en marcha](#puesta-en-marcha-una-vez) apuntando a esa llave:

```bash
export RAIZ_OPERATOR_KEY_ID=op-credenciales-2026-12
export RAIZ_OPERATOR_SECRET_FILE=~/raiz-credenciales.secret
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { signOperatorRequest } from "./dist/operator/auth.js";
const [resident] = process.argv.slice(1);
const body = JSON.stringify({ resident });
const path = "/v1/operator/credentials/revoke";
const keypair = Keypair.fromSecret(readFileSync(process.env.RAIZ_OPERATOR_SECRET_FILE, "utf8").trim());
const headers = signOperatorRequest(keypair, {
  keyId: process.env.RAIZ_OPERATOR_KEY_ID, audience: process.env.RAIZ_OPERATOR_AUDIENCE,
  method: "POST", path, body: Buffer.from(body, "utf8"),
});
const res = await fetch(process.env.RAIZ_RELAYER_URL + path, {
  method: "POST", headers: { ...headers, "content-type": "application/json" }, body, redirect: "error",
});
console.log(res.status, await res.text());
' G…residente
# 200 {"ok":true,"txHash":"…","ledger":…,"credential":{"resident":"G…","territoryId":"32371b84…71c8","issuedAt":…}}
```

Cada ejecución firma de nuevo (otro nonce), así que repetirla es seguro:

- **`200`**: revocada. `credential` dice cuál: su territorio y cuándo se emitió (segundos Unix).
- **`404 NOT_A_RESIDENT`**: esa dirección no tiene credencial. En un reenvío, es que **la revocación
  ya está hecha**: por el envío anterior, cuya respuesta no llegó, o por alguien antes. Si la hizo
  este relayer, está en el listado de abajo.
- **`403 NOT_ISSUING_AUTHORITY`**: el relayer no es la autoridad de su territorio (ver arriba).
- **`503 TX_TIMEOUT`** con `details.txHash`: el sobre está en vuelo. Repite al cabo de unos
  segundos; el relayer no firma otro mientras no sepa qué pasó con ese.
- **`401`**: la llave no es `credentials`, no está activa, la audiencia no es la del relayer o el
  reloj de la máquina se desvió más de 120 s.
- **`400 VALIDATION_ERROR`**: la dirección no es una cuenta G… ni un contrato C….

**Qué cambia en la cadena (D-22).** Governance borra la credencial, baja en uno el censo de su
territorio y emite `credential_revoked`. No toca los votos que esa dirección ya dio ni el censo de
las propuestas ya creadas: el quórum de una propuesta se calcula sobre el censo guardado al crearla.
Y en una propuesta solo vota una credencial emitida antes de crearla: si a una dirección se le
revoca la credencial y se le vuelve a emitir mientras una propuesta está abierta, no vota en esa.

**La invitación no cambia.** La invitación cuyo canje emitió la credencial sigue `redeemed`, con la
transacción de su canje, y su código no vuelve a servir. Para que esa dirección vuelva a ser
residente hace falta otro canje, con otro código (`invites issue`).

**Lo que queda en la base.** Cada revocación aceptada y cada una aplicada dejan su evento en la
[auditoría](#auditoría), que no se borra nunca: `credential.revocation_accepted` y
`credential.revoked`. La tarea del diario (`revoke-credential`) se borra a las 24 h
(`IDEMPOTENCY_TTL_MS`). De ahí salen dos listados estables, los que
[`audit reconcile`](#conciliar-las-credenciales-v2) cruza con las credenciales emitidas y revocadas
en la cadena:

| Listado | De dónde sale | Qué trae |
|---|---|---|
| Revocaciones aplicadas | los eventos `credential.revoked` de la auditoría (`CredentialRevocations.listApplied`, en `src/credentials/revocations.ts`), en orden y con el id del evento como cursor | `resident`, `territoryId`, `issuedAt` de la credencial revocada, `txHash`, `ledger`, `jobId` y `contract`, el Governance contra el que se hizo (`null` si la tarea se aceptó antes de la 0.5.0) |
| Canjes aplicados | la tabla de invitaciones, las `redeemed` (`invites list --status redeemed`) | la dirección (`residentAddress`), el territorio, `txHash` y `ledger`; el Governance, en el evento `invite.redeemed` de cada una |

Una revocación que no llegó a aplicarse no está en el primero: en la cadena no pasó nada. El evento
`credential.revoked` lo escribe el relayer en la misma transacción en que la tarea termina bien, la
cierre quien la cierre: la propia petición, la recuperación tras una caída o `jobs settle
--applied` ([runbook](#runbook-una-tarea-en-revisión)). No hay una orden que las liste todas:
`audit tail` las muestra entre los demás eventos, y `audit reconcile` dice cuáles no cuadran con la
cadena.

## Índice de eventos

El RPC público conserva unos siete días de eventos. Para que los pagos y las ejecuciones de
propuestas se puedan seguir consultando después, el relayer los copia a su base a medida que
ocurren y los sirve en [`GET /v1/events`](api.md#get-v1events-público-sin-red). Con un despliegue v2 copia también
las credenciales de residente que emite y revoca Governance, que no sirve, y con los pagos calcula
la [métrica del aporte](api.md#get-v1metricscontribution-público-sin-red).

- **Fuentes.** Qué contrato emite qué sale del archivo de despliegue, no de la configuración. Con
  uno v1: el Pool, `payment`; el Treasury, `execution`. Con uno v2, las de
  [abajo](#las-fuentes-de-v2). Cada fuente lleva la versión del formato de su evento (1 en los
  contratos v1, 2 en los v2) y avanza por su cuenta, con su cursor.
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
- **Una versión, un decodificador.** Cada fuente se lee con el decodificador de su versión: los de
  v1 no se aplican a los contratos v2, ni los de v2 a los v1. Si la base ya tiene la fuente de ese
  contrato y ese tipo con otra versión, esa fuente se detiene (`SOURCE_MISMATCH`, en
  [la tabla](#cuando-una-fuente-se-detiene)).

### Las fuentes de v2

Con un archivo de despliegue de esquema 2 el índice lee cuatro fuentes, todas con la versión 2 del
formato. La forma exacta de cada evento —sus temas y las claves de su mapa de datos— es la de los
vectores de los contratos (`contracts/vectors/events.json` del monorepo), copiados en
`test/fixtures/vectors/`: un test falla si la copia no coincide con su SHA-256.

| Contrato | Primer tema | `kind` | Qué guarda | Dónde sale |
|---|---|---|---|---|
| Pool | `payment_v2` | `payment` | el territorio, el comercio, el activo, el precio, el aporte y si el interruptor del aporte estaba encendido | `GET /v1/events` y la métrica del aporte |
| Treasury | `execution_v2` | `execution` | la propuesta, el monto y quien recibió los fondos | `GET /v1/events` |
| Governance | `credential_issued` | `credential_issued` | el territorio, la dirección del residente y cuándo se emitió la credencial | en ninguna ruta: es para `audit reconcile` |
| Governance | `credential_revoked` | `credential_revoked` | lo mismo, de la credencial que se revocó | en ninguna ruta: es para `audit reconcile` |

Lo demás que emiten los contratos v2 (altas de territorios, altas y bajas de comercios, la bóveda,
propuestas, votos y recuentos, cambios de operador…) no se indexa. Como con v1, cada fuente pide a `getEvents` todo lo que su contrato
emite con ese primer tema; un evento con ese tema y otra forma no se guarda y su ledger queda como
hueco `undecodable`.

Las credenciales no salen por la API pública aunque estén en la cadena: juntas y decodificadas son
el censo de residentes de cada territorio ([por qué](api.md#las-credenciales-no-se-sirven)). Sí
cuentan para `events.throughLedger` y `events.gaps` de `/v1/health`: si una fuente de credenciales
se detiene, `throughLedger` deja de subir aunque los pagos sigan entrando.

Con una base que ya tenía las fuentes de un despliegue v1, las de v2 son fuentes nuevas: empiezan
en su [punto de partida](#desde-dónde-empieza), y las de v1 quedan inactivas, con lo que ya tenían.

### Qué guarda

| Tabla | Qué tiene | Cuánto dura |
|---|---|---|
| `event_sources` | una fila por contrato y tipo de evento: desde qué ledger responde, hasta cuál lleva leído y su cursor | siempre |
| `events` | de cada evento: su `id`, el ledger y su hora de cierre, el hash de la transacción, el territorio y los datos decodificados | siempre: no se purgan |
| `event_gaps` | los tramos de ledgers en los que puede faltar algo, con su motivo y cuándo se detectaron | siempre: no se borran |

De un pago de v1 se guardan el comercio, el monto, la propina y el territorio. **La dirección de quien
pagó no se guarda**: el decodificador comprueba que el dato está y no lo devuelve, así que no llega
a la base, a un respaldo ni a un log; tampoco se guarda el XDR original del evento. La transacción
sigue siendo pública en la cadena, y su hash está aquí. Lo que el relayer no hace es mantener,
pasados los siete días del RPC, una lista propia de quién pagó a quién. Un test indexa un pago real
de testnet y busca los bytes de esa dirección en el archivo de la base, en su WAL y en el log.

El evento de pago de v2 ya no lleva a quien pagó (D-21 del plan del SOW 2): se guardan el comercio,
el activo, el precio, el aporte, el interruptor y el territorio. De una credencial se guardan la
dirección del residente, el territorio y la fecha de emisión que dice el evento: es lo que
`audit reconcile` cruza con los canjes, y no sale por ninguna ruta.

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
`complete: false`; la métrica del aporte, también, si el hueco toca el tramo que se le pide.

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

### Runbook: una fuente con huecos

**Cuándo:** `events.gaps` de `/v1/health` sube, `GET /v1/events` responde `complete: false`, o la
métrica del aporte responde `"gaps"` en `incompleteReasons`.

1. **Ver qué falta.** `GET /v1/events` trae los huecos de los pagos y las ejecuciones, con su
   `kind`, su `contractId`, su tramo y su `reason`; la métrica, los de los pagos que tocan su tramo.
   Los de las credenciales no salen en ninguna ruta: son la diferencia entre `events.gaps` de
   `/v1/health` y el `gapCount` de `GET /v1/events`, y el log dice cuáles (las dos líneas `warn` de
   abajo llevan el `kind`).
2. **Si es `retention`**, el RPC ya no tenía esos ledgers cuando el relayer fue a leerlos: el
   relayer estuvo parado, con el índice apagado o sin llegar al RPC más de unos 7 días, o
   `EVENT_INDEX_START_LEDGER` apuntaba más atrás. El log lo dijo en su momento: `el RPC ya no
   conserva lo que tocaba leer; queda un hueco…`, con el tramo. **Lo perdido no se recupera desde
   el relayer**: no hay un comando que lo traiga. La fuente ya siguió leyendo desde lo más antiguo
   que conservaba el RPC; no hay que hacer nada para que continúe.
3. **Si es `undecodable`**, en ese ledger hubo un evento con el tema de la fuente y otra forma. El
   log dice cuál y qué no cuadró: `un evento no tiene la forma esperada…`, con su `eventId`, su
   `ledger` y su `reason`. Comparar con los vectores de los contratos: si los contratos cambiaron
   el formato (una actualización), el relayer necesita una versión que lo sepa leer. Los demás
   eventos de ese ledger sí están.
4. **Para la métrica**, un tramo que toca un hueco nunca sale `complete: true`, y el job `metric`
   falla con razón: el número no se puede dar entero desde el índice. Si el tramo declarado
   todavía está dentro de la retención del RPC, `tools/metric` lo puede leer de la cadena; si ya no,
   lo que queda es lo que ese job archivó.

**Para que no pase:** que `events.throughLedger` de `/v1/health` no se quede quieto más de unas
horas (sube cada pocos segundos con el índice sano). Una parada más corta que la retención no deja
hueco: al volver, cada fuente sigue desde su cursor. Y con una base nueva para un despliegue nuevo,
`EVENT_INDEX_START_LEDGER` en el ledger del despliegue, mientras el RPC todavía lo conserve, para
que el índice responda desde el principio ([desde dónde empieza](#desde-dónde-empieza)).

### Cuando una fuente se detiene

Hay cosas que el índice no acepta, porque seguir sería adivinar. Detienen a **esa** fuente —las
demás siguen— y de la página no se escribe nada:

| `code` en el log | Qué pasó |
|---|---|
| `EVENT_CONFLICT` | El RPC devolvió un evento con un `id` que ya está guardado, y con otro contenido; o un evento ya guardado (la misma transacción y la misma posición) con otro `id` |
| `CURSOR_REGRESSED` | El cursor que devolvió queda por detrás de lo que ya estaba leído, también dentro de un mismo ledger |
| `CURSOR_AHEAD` | El cursor que devolvió queda por delante del último ledger que esa misma respuesta dice tener |
| `CURSOR_FORMAT` | Un cursor, el que devolvió el RPC o el guardado, no tiene la forma esperada |
| `EVENT_MALFORMED` | Un evento llegó sin su `id`, su ledger, su hora o su transacción, o no cuadran entre sí |
| `RANGE_UNKNOWN` | `getHealth` no dijo qué rango de ledgers conserva el RPC, o `getEvents` no dijo cuál es su último ledger |
| `SOURCE_MISMATCH` | La base ya tiene la fuente de ese contrato y ese tipo con otra versión del formato: el archivo de despliegue pone como contrato v2 uno que la base conoce como v1, o al revés. No se le aplica el decodificador nuevo ni se sigue su cursor. Hay que revisar los contratos del archivo de despliegue |

El relayer lo vuelve a intentar en cada pasada —si la causa era pasajera, sigue solo— y lo escribe
en el log con nivel `error`: `índice de eventos: la fuente no avanza hasta que alguien lo revise`.
La línea sale al primer fallo y después cada vez que la racha se duplica (2, 4, 8…), para no
repetirla cada 10 s. Un fallo de red es un `warn` con esa misma cadencia: `no se pudo leer; se
reintenta en la próxima pasada`.

**Cómo se ve desde fuera:** `events.throughLedger` de
[`/v1/health`](api.md#get-v1health-público-cache-10-s) deja de subir, también si la que se detuvo es una
fuente de credenciales. Con el índice sano sube cada pocos segundos. Si se quedó quieto: mirar el log y correr [`npm run sonda`](../README.md#tests), que ejecuta el
indexador contra la red sin tocar la base. Si el RPC cambió de formato, toca actualizar el relayer.

### Lo que esto no hace

- **No trae historia.** Empieza donde el RPC todavía conserva datos. Lo anterior al `startLedger`
  de una fuente no está, y un hueco no se rellena.
- **Confía en el RPC.** Da por leído un ledger que el RPC dice haber recorrido, si no pasa del
  último que esa misma respuesta dice tener: si el RPC omitiera un evento, el índice no lo sabría.
  Lo que sí detecta está en la tabla de arriba. Para comprobar un
  dato, cada evento lleva el `txHash` con el que buscarlo en la cadena.
- **Solo unos pocos tipos de evento:** de los contratos v1, `payment` y `execution`; de los v2,
  `payment_v2`, `execution_v2`, `credential_issued` y `credential_revoked`. Lo demás que emiten los
  contratos no se indexa.
- **Un despliegue a la vez.** Las fuentes son las del archivo de despliegue. Si cambia, las
  anteriores quedan con `active: false`: lo guardado se sigue sirviendo, y lo que esos contratos
  emitan después ya no se lee.
- **Una sola métrica.** `GET /v1/events` sirve eventos, no totales: quien sume tiene que mirar
  `complete`, `gaps` y el `startLedger` de cada fuente. El único total que da el relayer es la
  [métrica del aporte](api.md#get-v1metricscontribution-público-sin-red), que ya hace esas
  comprobaciones.
- **Necesita un RPC que entienda el comodín `**`** en el filtro de temas de `getEvents`. El de
  testnet (30.0.1) lo entiende, y la sonda lo comprueba en cada corrida con eventos reales, con las
  fuentes de v1 y, cuando el despliegue de v2 está en el repo, con las de v2.
- **CORS solo en tres lecturas, y solo con un despliegue v2:** `GET /v1/events`, la métrica y
  `GET /v1/health` ([CORS](api.md#cors-de-las-lecturas-públicas)).

## Conciliar las credenciales (v2)

`raiz-relayer audit reconcile` cruza lo que el Governance del despliegue emitió y revocó en la
cadena —los `credential_issued` y `credential_revoked` que guardó el [índice](#las-fuentes-de-v2)—
con los canjes y las revocaciones que constan en la base. Es lo que dice si alguien emitió o revocó
credenciales con la cuenta del operador sin pasar por el relayer (TM-V2-04, en el
[modelo de amenazas](threat-model.md#interfaz-v2)).

Solo lee: la base, en solo lectura, y el archivo de despliegue (`DEPLOYMENTS_FILE`, el mismo que usa
el servidor), para saber cuál es el Governance. No usa la red ni escribe nada: se puede correr con el
relayer encendido, y también contra la copia restaurada de una instantánea (`--db <ruta>`). Con un
despliegue de esquema 1 no hay credenciales que cruzar y sale con 4.

```bash
node dist/cli.js audit reconcile                                # todo lo que conocen el índice y la base
node dist/cli.js audit reconcile --from-ledger 1200000 --to-ledger 1300000
node dist/cli.js audit reconcile --admin-territory <id del territorio, 64 hex>   # se puede repetir
node dist/cli.js audit reconcile --json                         # el mismo informe, en JSON
```

**Cuándo correrla:**

- Después de cada jornada de inscripción y, si no, una vez por semana. El índice guarda lo que lee
  y no lo borra: lo que importa es que lo haya leído (ver el límite, abajo), no correrla a tiempo.
- Cuando se sospecha de una clave que firma por la cuenta del operador (`RELAYER_SIGNER_SECRET` u
  otro firmante de esa cuenta): lo que haya emitido o revocado sin pasar por el relayer sale aquí.
- Después de cerrar a mano la tarea de un canje o de una revocación (`jobs settle`): si la decisión
  no fue la buena, sale aquí.
- Después de restaurar una instantánea, cuando el índice se haya puesto al día: los canjes y las
  revocaciones posteriores a la instantánea siguen en la cadena, pero ya no en la base.

**El límite: lo que el índice no vio no se puede conciliar.** La orden solo sabe lo que hay en la
base. Cada fuente responde desde su `startLedger` hasta el último ledger que leyó, menos sus
[huecos](#huecos). Lo anterior a que empezara, lo que cayó en un hueco —por ejemplo, porque el
relayer estuvo parado más de lo que conserva el RPC, unos siete días— y lo posterior a lo último
leído salen como "sin cobertura", nunca como "cuadra", y con eso la orden no sale con 0. Lo perdido
no se recupera desde el relayer ([runbook](#runbook-una-fuente-con-huecos)). Para que no pase: que
`events.throughLedger` no se quede quieto y, con una base nueva, `EVENT_INDEX_START_LEDGER` en el
ledger del despliegue ([desde dónde empieza](#desde-dónde-empieza)).

**Qué cuenta:**

- De la cadena, los eventos del Governance del archivo de despliegue. Los de otro Governance que
  tenga el índice, de un despliegue anterior, no.
- De la base, los canjes aplicados (las invitaciones `redeemed`) y las revocaciones aplicadas
  (`credential.revoked`) hechos contra ese Governance. Desde la 0.5.0, cada uno lleva en la
  auditoría el Governance contra el que se hizo (`contract`, en `invite.redeemed` y en
  `credential.revoked`): lo anota la ruta en la tarea al aceptarla, no se deduce de la configuración
  al cerrarla. Los de otro contrato —los de v1, o los de otro despliegue— no cuentan: solo se dice
  cuántos hay. Los que no lo llevan, de antes de la 0.5.0, salen aparte, "sin atribuir".

**Recomendado, no obligatorio: que el relayer de v2 empiece con una base nueva.** Una base que viene
de la 0.4.0 tiene canjes sin el Governance anotado. Mientras caigan en el rango, la orden los lista
como "sin atribuir" y sale con 3; con una base así, un `--from-ledger` posterior al último de ellos
los deja fuera.

**Cómo cruza.** Primero por la transacción: un evento y una fila con el mismo hash, el mismo
territorio y el mismo residente son la misma emisión o la misma revocación. Después, lo que siga
suelto, por territorio y residente, uno a uno en orden de ledger y solo si la fila no dice ledger o
dice el del evento. Una dirección puede tener varias parejas de emisión y revocación: volver a
emitir después de revocar cuadra. El cruce mira todo lo que hay; el rango solo decide qué se cuenta
y qué se lista.

**Cómo leer la salida.** La primera línea dice el Governance y el rango: por defecto, de lo más
antiguo a lo más reciente que conocen el índice y la base. Después vienen la cobertura de cada
fuente, con cada tramo sin cobertura y su motivo; los conteos (eventos en la cadena, filas en la base
y cuántos cuadran), y una línea por elemento de cada lista que no esté vacía, con su territorio, su
residente, su transacción y su ledger ("-" si no lo tiene). La última línea dice con qué sale.

| Lista | Qué es | Con qué sale |
|---|---|---|
| Descuadres | Los cuatro de la tabla de abajo | 1 |
| Sin cobertura | Un canje o una revocación de la base cuyo ledger el índice no cubre: no se puede decir si su evento está | 3, si no hay descuadres |
| Sin atribuir | Un canje o una revocación que no dice contra qué Governance se hizo. Dice si su evento está en el índice, pero no cuenta | 3, si no hay descuadres |
| En curso | La tarea de un canje o de una revocación que sigue abierta (aceptada, en vuelo o en revisión), con su número, y su evento si ya está. Hay que correr la orden otra vez cuando se cierre ([una tarea en revisión](#runbook-una-tarea-en-revisión)) | 3, si no hay descuadres |
| De territorios con admin propio | Un evento sin fila de un territorio que se declaró con `--admin-territory`: lo emitió o lo revocó su admin, que no pasa por el relayer. Lo que se compruebe, con ese admin | No cambia |
| De otro contrato | Solo cuántos: canjes y revocaciones de otro Governance | No cambia |

Con `--json` sale el mismo informe, sin texto: `ok`, `exitCode`, `governance`, `range`, `coverage`
(por fuente: `startLedger`, `lastLedger`, `gapCount` y `uncovered`, cada tramo con `fromLedger`,
`toLedger` y `reason`), `counts` y las listas `mismatches`, `uncovered`, `unattributed`, `inFlight` y
`territoryAdmin`. Ninguna salida lleva un código de invitación ni su hash: de cada fila, la
dirección, el territorio, la transacción y el ledger, lo mismo que dice la cadena
([inventario de datos](data-inventory.md#lo-que-sale-del-relayer)).

| Código | Qué significa |
|---|---|
| 0 | Todo cuadra y el índice cubre el rango entero |
| 1 | Hay descuadres, listados. Puede haber además elementos de las otras listas |
| 2 | Uso incorrecto: una opción que no va con la orden, un ledger que no es un entero de 1 a 2 147 483 647, `--from-ledger` mayor que `--to-ledger` o un `--admin-territory` que no tiene 64 caracteres hex. No lee nada |
| 3 | Sin descuadres, pero no todo se puede afirmar: el índice no cubre el rango entero, no hay nada que conciliar o hay elementos sin cobertura, sin atribuir o en curso |
| 4 | No se pudo conciliar: el archivo de despliegue no se lee o es de esquema 1, o la base no existe, no es del relayer o no está al día (`Error [CÓDIGO]: …`) |

**Qué hacer con cada descuadre.** Lo primero, buscar su transacción en un explorador: quién la
firmó, cuándo y con qué resultado.

| Descuadre (`type` en el JSON) | Qué dice | Qué hacer |
|---|---|---|
| Credencial emitida por fuera del canje (`issued_outside_redemption`) | Governance emitió una credencial que no tiene canje en la base | Hay causas que no son un ataque: la base se restauró de una instantánea anterior al canje, la tarea del canje se cerró como no aplicada (`jobs settle --not-applied`) cuando sí se aplicó, o el territorio tiene admin propio (repite con `--admin-territory`). Si no es nada de eso, alguien firmó por la cuenta del operador sin pasar por el relayer: **revoca** la credencial con `POST /v1/operator/credentials/revoke` ([cómo](#revocar-una-credencial-v2)) y **revisa quién tiene la clave del operador**: los firmantes de su cuenta en Horizon y dónde está `RELAYER_SIGNER_SECRET`. Si alguna se expuso, [rota la cuenta del operador](#runbook-rotar-la-cuenta-del-operador-v2) |
| Canje sin su `credential_issued` (`redemption_without_event`) | La base dice que el canje se aplicó, en un ledger que el índice cubre, y la cadena no tiene su emisión | Si la transacción no se aplicó, el canje se dio por bueno a mano (`jobs settle --applied`) sin serlo: esa dirección no tiene credencial, y necesita otro código. Si se aplicó, el índice se saltó el evento: revisa sus huecos y el log |
| Revocación hecha por fuera del relayer (`revoked_outside_relayer`) | Governance revocó una credencial que no tiene revocación en la base | Las mismas causas que en la primera fila, con la revocación en lugar del canje. Si no es ninguna, alguien firmó por la cuenta del operador: revisa quién tiene su clave, como arriba. Si esa persona debía seguir siendo residente, dale otro código |
| Revocación sin su `credential_revoked` (`revocation_without_event`) | La base dice que la revocación se aplicó, en un ledger que el índice cubre, y la cadena no la tiene | Casi siempre, un `jobs settle --applied` equivocado: la credencial sigue. Revócala otra vez con `POST /v1/operator/credentials/revoke`; si responde `404 NOT_A_RESIDENT`, ya no la tiene |

### Lo que esto no hace

- **No impide nada.** Detecta después: una credencial emitida por fuera ya pudo votar cuando la
  orden la encuentra.
- **No mira la cadena.** Cruza lo que guardó el índice, y el índice confía en el RPC
  ([lo que esto no hace](#lo-que-esto-no-hace-2)): si el RPC omitiera un evento, la orden no lo
  sabría.
- **No sabe qué territorios tienen admin propio.** Se le dicen con `--admin-territory`; sin eso, lo
  que haga su admin sale como descuadre.
- **No compara el censo** que guarda Governance (`get_census`), que no depende de la retención del
  RPC: necesitaría leer la cadena.

## La lista de credenciales para la CLI de TTL (v2)

La CLI de TTL del monorepo (`tools/ttl`) mantiene vivas las entradas de los cinco contratos v2. Casi
todas las encuentra leyendo la cadena; las credenciales de residente (`Credential(dirección)` de
Governance), no: el contrato no guarda ninguna lista de residentes, así que esa CLI necesita que se
la den (`--list credentials=<archivo>`). `raiz-relayer audit ttl-list` la saca del
[índice](#las-fuentes-de-v2): una credencial está viva si el último evento de su residente en el
Governance del despliegue es `credential_issued`. Quién la emitió no importa: también cuentan las
del admin de un territorio.

Lee lo mismo que [`audit reconcile`](#conciliar-las-credenciales-v2): la base, en solo lectura, y el
archivo de despliegue (`DEPLOYMENTS_FILE`). No usa la red ni escribe nada. Por la salida estándar va
solo la lista, en el formato que lee la CLI de TTL (`raiz-ttl-list/1`); el resumen y los avisos, por
la salida de errores.

```bash
node dist/cli.js audit ttl-list > credenciales.json
node dist/cli.js audit ttl-list --from-ledger 1200000 > credenciales.json   # el ledger del despliegue del Governance
```

```json
{
  "schema": "raiz-ttl-list/1",
  "list": "credentials",
  "contract": "<el Governance del despliegue>",
  "variant": "Credential",
  "ledger": 1300000,
  "items": [["G…"], ["G…"]]
}
```

`ledger` es hasta dónde leyeron las dos fuentes de credenciales (`credential_issued` y
`credential_revoked`); lo que una haya leído más allá entra en la próxima. Los residentes van
ordenados y sin repetir.

**Sácala justo antes de usarla.** La CLI de TTL comprueba que cada credencial de la lista existe en
la red: si una se revocó después de `ledger`, su entrada ya no está y esa CLI se niega a seguir
(`MISSING`). Basta con sacar la lista otra vez.

**El límite es el de la conciliación: lo que el índice no vio no está en la lista.** Si una fuente
no cubre el tramo que va del principio a `ledger` —un [hueco](#huecos), lo que todavía no leyó, o un
índice que empezó después del despliegue—, la lista sale igual, el aviso dice qué tramo falta y por
qué, y la orden sale con 3. El principio es `--from-ledger`, si se da: con el ledger del despliegue
del Governance, la orden sabe si el índice empezó tarde. Sin él, el principio es lo más antiguo que
conoce la base (el `startLedger` de las fuentes, el primer evento y el primer canje o la primera
revocación de ese Governance), y solo un canje anterior al índice delata que empezó tarde. Una
credencial emitida en un tramo sin cobertura no está en la lista y la CLI de TTL no la extiende: lo
perdido no se recupera desde el relayer ([runbook](#runbook-una-fuente-con-huecos)), y esas
credenciales hay que buscarlas en la cadena (un explorador, o `get_credential` de cada dirección
candidata).

| Código | Qué significa |
|---|---|
| 0 | La lista está completa: el índice cubre el tramo entero, en las dos fuentes |
| 2 | Uso incorrecto: una opción que no va con la orden o un `--from-ledger` que no es un entero de 1 a 2 147 483 647. No lee nada |
| 3 | La lista sale, pero puede estar incompleta: un tramo sin cobertura en una fuente, la fuente de las revocaciones que falta o no ha leído nada, o eventos sin un residente legible |
| 4 | No hay lista y la salida estándar queda vacía: el archivo de despliegue no se lee o es de esquema 1, la base no existe o no está al día (`Error [CÓDIGO]: …`), el índice no tiene las emisiones de ese Governance o no ha leído nada, o `--from-ledger` queda después de lo leído |

La lista dice qué direcciones son residentes. Está en la cadena, pero junta y legible abarata hacer
el censo de un territorio; por eso [`GET /v1/events` no sirve las credenciales](api.md#las-credenciales-no-se-sirven).
Guárdala solo mientras haga falta y no la publiques.

## El cobro de sobres del pago diferido (v2)

Con [`POCKET_DEPLOYMENT_FILE`](deployment.md#el-contrato-del-pago-diferido-pocket_deployment_file) el
relayer cobra los sobres que le mandan ([la ruta](api.md#post-v1envelopes--cobrar-un-sobre-esquema-2)).
Lo hace con la cuenta firmante, que paga cada comisión en XLM. No hay nada más que encender.

- **Si se acaba el XLM**, los cobros fallan con `TX_FAILED` y `txInsufficientBalance`. Los sobres
  siguen valiendo: se cobran al reponerlo, o con otra cuenta, mientras no venzan.
- **Qué se cobró.** Cada cobro es una tarea `pocket_redeem` del
  [diario](#diario-de-tareas), que `raiz-relayer jobs list` enseña durante 24 h. El digest de cada sobre
  y su transacción se quedan en la tabla `pocket_settlements`. Quien tenga un sobre y no sepa cómo quedó
  puede volver a mandarlo: si está pagado se lo dice, y si no, lo cobra.
- **Una tarea `pocket_redeem` con `TX_FAILED` y un `ledger`** costó una comisión. Casi siempre es una
  carrera: otra cuenta cobró esa llave antes. También puede ser que el comercio dejara de poder recibir
  con la transacción de camino, y entonces la llave sigue sin usar. A la tercera de una misma llave el
  relayer deja de mandarlas durante 24 h. No hay que hacer nada.
- **Una en revisión** se cierra con `--not-applied`, se sepa o no qué pasó. No hay riesgo de pagar dos
  veces, porque el contrato no deja, y si el sobre ya estaba pagado lo dirá la cadena. La orden no
  admite `--applied`: la pasarela lo daría por pagado sin mirar. Mientras siga abierta, este relayer
  no cobra ese sobre.

### Cobrar un sobre desde una terminal

Un sobre se puede cobrar sin ningún relayer. `raiz-relayer redeem` comprueba lo mismo que la ruta y
manda la transacción desde tu cuenta, que paga la comisión. Vale cualquier cuenta de testnet con XLM:
el dinero va siempre al comercio que nombra el sobre.

Hacen falta Node 24, este repositorio con `npm ci` hecho y la
[CLI de Stellar](https://developers.stellar.org/docs/tools/cli), que es quien firma:

```bash
stellar keys generate cobrador --network testnet --fund    # una cuenta nueva con XLM, si no tienes otra
npm run -s cli -- redeem --envelope sobre.json --source cobrador
```

- `sobre.json` es el cuerpo de [la ruta](api.md#post-v1envelopes--cobrar-un-sobre-esquema-2). También
  vale un archivo con el texto del código QR del pago (`raiz:sobre:2:…`).
- `--source` es el nombre de una identidad de esa CLI, nunca una clave. La clave no pasa por la orden.
- Con una misma cuenta, de una orden en una. Dos a la vez usan el mismo número de secuencia: entra una
  sola, y la otra sale con 3.
- Cobra los sobres del `pocket` de testnet que lleva el repositorio. Con otro despliegue, di cuál en
  `DEPLOYMENTS_FILE` y `POCKET_DEPLOYMENT_FILE`; con otro RPC, en `RPC_URL`.

El resultado sale en JSON por la salida estándar, con la forma de la respuesta de la ruta, y un resumen,
por la de errores.

| Sale con | Cuándo |
|---|---|
| 0 | El sobre está pagado. `txHash` va a `null` si no fue con la transacción de esta orden |
| 1 | No se puede cobrar: `ENVELOPE_REJECTED`, `ENVELOPE_CONFLICT` o `ENVELOPE_EXPIRED` |
| 2 | La orden está mal escrita |
| 3 | Se puede volver a intentar, con esa cuenta o con otra. Si el sobre es de otro contrato, con su despliegue |
| 4 | No se pudo leer el sobre o la configuración, o la CLI de Stellar no firmó. La salida estándar queda vacía |

## Los recibos del pago diferido (v2)

El relayer comprueba la atestación de las llaves de un bolsillo y firma un recibo por llave
([la ruta](api.md#post-v1pocketsidreceipts--los-recibos-de-un-bolsillo-esquema-2)). Con un despliegue de esquema 2 se enciende así:

1. **La clave.** Una propia, que solo firma recibos. No hace falta crear su cuenta en la red.

   ```bash
   stellar keys generate raiz-recibos
   stellar keys public-key raiz-recibos    # la pública: la app la lleva fijada
   ```

2. **La configuración.** `POCKET_DEPLOYMENT_FILE` dice qué contrato es, y `RECEIPT_SIGNING_SECRET`,
   con qué clave se firma ([variables](deployment.md#variables-de-entorno)).
3. **La comprobación.** `curl -s http://127.0.0.1:8080/v1/health | jq .pocket` tiene que dar el
   contrato y la clave pública que lleva la app. Con otra clave, sus recibos no le sirven.

En el log, cada bolsillo que recibe recibos deja una línea `recibos firmados`, con el nivel de cada
llave (`levels`). `recibos: no se pudo descargar la lista de revocación de Google` avisa de que
Google no responde: hasta que vuelva no se firman recibos nuevos, y los que ya se dieron se siguen
dando.

### Si la clave de los recibos se compromete

Quien la tenga puede firmar un recibo de un bolsillo que no existe, y un comercio sin señal lo daría
por bueno. No puede mover fondos ni cobrar nada.

1. Quita `RECEIPT_SIGNING_SECRET` y reinicia: el relayer deja de firmar.
2. Crea otra clave y publica una versión de la app que la lleve. Las versiones anteriores seguirán
   aceptando recibos de la clave comprometida.
3. Pon la clave nueva. Los bolsillos que ya tenían recibos reciben otros, firmados con ella.

La base guarda los que firmó el relayer (`pocket_receipts`): uno que no está ahí no es suyo, salvo que
se haya [restaurado un respaldo](deployment.md#respaldo-y-restauración) anterior a él. Cambiar la clave
sin que nadie tenga que actualizar la app no está resuelto.

## Runbook: rotación de la clave del admin

Es el runbook de un despliegue v1, donde la cuenta firmante es la del admin. En v2 la clave del
admin no está en el relayer: lo que se rota del lado del relayer es la cuenta del operador
([rotar la cuenta del operador](#runbook-rotar-la-cuenta-del-operador-v2)).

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
[`docs/evidencia/rotacion_clave_2026-10-04.md`](evidencia/rotacion_clave_2026-10-04.md).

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
- **(c) con la 0.5.0 o posterior:** la variable se llama `RELAYER_SIGNER_SECRET`, y
  `RELAYER_ADMIN_SECRET` sigue valiendo como su nombre anterior. Cambia la que tenga la app: si
  quedan las dos con valores distintos, el relayer no arranca.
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

## Runbook: rotar la cuenta del operador (v2)

**Cuándo:** con un despliegue v2, la clave de la cuenta del operador se ha expuesto (o se sospecha),
o toca cambiar de cuenta. El relayer firma por la cuenta del operador; la del admin vive en frío y
es la única que puede nombrar otro operador.

Si basta con cambiar la **clave** y la cuenta sigue siendo la misma `G…`, no hace falta tocar los
contratos: es la [rotación de la clave del admin](#runbook-rotación-de-la-clave-del-admin) con la
cuenta del operador en lugar de la del admin, y `signerAuthorized` sigue cada paso.

Cambiar de **cuenta** son tres transacciones del admin: `set_operator` en el Pool, en Governance y
en Rewards (7.2.3 del plan del SOW 2); Treasury y el adaptador de rendimiento no guardan operador
(4.4).

1. **Preparar la cuenta nueva.** Con XLM para las comisiones y, porque el faucet paga desde la
   cuenta firmante, con la trustline del activo del faucet y saldo de él.
2. **Las tres transacciones del admin**, firmadas con su clave, fuera del relayer:
   `set_operator(<cuenta nueva>)` en el Pool, en Governance y en Rewards.
3. **Cambiar el relayer, las dos cosas a la vez, y reiniciarlo:** `operator` en el archivo de
   despliegue (`DEPLOYMENTS_FILE`), que es de donde el relayer saca la cuenta por la que firma, y
   `RELAYER_SIGNER_SECRET`, con la clave de la cuenta nueva. Con solo una de las dos cambiada la
   clave no puede firmar por la cuenta y el relayer no arranca (línea `fatal` con la cuenta, el
   firmante y el motivo); si Horizon no contestara al arrancar, arrancaría sin verificar y la
   primera lectura de `/v1/health` lo diría con `signerAuthorized: false`.
4. **Comprobar** en `/v1/health`: `signerAccount` es la cuenta nueva, `signer` es su clave y
   `signerAuthorized` es `true`. El `admin` no cambia.

**En medio**, desde la primera `set_operator` hasta el reinicio, el relayer no puede firmar como
operador: sigue firmando por la cuenta vieja, y un contrato que ya tiene la nueva rechaza lo que
pide el operador. `/v1/health` **no** lo muestra: `signerAuthorized` sigue en `true`, porque mide si
la clave puede firmar por la cuenta en el ledger, no si los contratos la reconocen como operador.
Lo dicen los POST que fallan. El relayer no lee el operador que guardan los contratos (lo saca de
`DEPLOYMENTS_FILE`); mientras no lo haga, el tramo intermedio se comprueba con `config()` de cada
contrato por la CLI, simulando y sin enviar: entre otros campos, devuelve su `operator`.

```bash
# Para el Pool, Governance y Rewards. --send=no solo simula: no firma ni envía nada.
stellar contract invoke --id <contrato> --source-account <una cuenta G…> --network testnet --send=no -- config
```

Si no quieres que firme nada en ese rato, páralo antes de la primera transacción y arráncalo con la
configuración nueva después de la tercera.

## Runbook: restaurar y extender el TTL de la demo

El estado de los contratos caduca: cada entrada (la instancia de un contrato, su Wasm, un comercio,
una propuesta) tiene un TTL en ledgers y, al agotarse, se archiva. Los contratos v1 no extienden su
propio TTL, así que hay que hacerlo desde fuera. No requiere la clave del admin: `RestoreFootprint`
y `ExtendFootprintTTL` los puede enviar cualquier cuenta.

**Síntomas.** El workflow `sonda` marca `ttl.contratos` (aviso por debajo de 14 días; el job diario
falla por debajo de 7) o `ttl.restauracion` declara entradas por restaurar. En la app, una pantalla
que solo lee pide firmante: una simulación sobre algo archivado deja de ser de solo lectura. El
primer pago tras el archivado paga además la restauración.

La sonda mira el TTL de los dos despliegues, el de v1 y el de v2, con el mismo umbral, y cada aviso
dice de qué esquema es (`sonda v1 ttl.contratos` o `sonda v2 ttl.contratos`). Este runbook es el de
**v1**, el de la demo. Para v2, ver [más abajo](#el-ttl-de-v2).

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

**Cuánto cuesta** (testnet, 8 de diciembre de 2026, [evidencia](evidencia/ttl_demo_2026-12-08.md)):
restaurar 60 entradas y extender 82 a 45 días, 70,78 XLM. Casi todo es el Wasm de los cinco
contratos (72,5 KB): mantenerlo vivo cuesta del orden de 1,5 XLM al día.

### El TTL de v2

`ttl-demo` es de v1: descubre las claves con `Pool.list_barrios` y las demás lecturas de v1, y no
sirve para los contratos v2. La herramienta de v2 es la CLI de TTL del monorepo (`tools/ttl`, D-40 y
sección 10.2 del plan del SOW 2; su README dice cómo se usa). Las credenciales de residente las
enumera con la lista que saca este relayer ([cómo](#la-lista-de-credenciales-para-la-cli-de-ttl-v2)).
Si la sonda avisa por v2, lo que marca `ttl.contratos` son la instancia y el Wasm de sus cinco
contratos: se extienden con
`ExtendFootprintTTL` (o se restauran con `RestoreFootprint`, si ya se archivaron), que puede enviar
cualquier cuenta, sin ninguna clave del proyecto. `ttl.restauracion` dice si la lectura de la lista
de territorios (`Pool.list_territories`) tendría algo que restaurar.

## Runbook: re-fondear el faucet

El faucet paga desde la cuenta firmante: el admin en v1, que es lo que describe este runbook; en
v2, la cuenta del operador (`signerAccount` en `/v1/health`), con el activo de `asset`. El
procedimiento de v2 es el mismo con esa cuenta y ese activo.

**Síntoma:** `POST /v1/faucet` responde `503 FAUCET_EMPTY`, o `GET /v1/health` muestra
`faucet.enabled = false` / `signerAssetStroops` bajo (`adminUsdcStroops` hasta la 0.4.0). El admin (`GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P`)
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
curl -s https://raiz-relayer.fly.dev/v1/health | jq .faucet     # enabled=true, adminUsdcStroops (signerAssetStroops desde la 0.5.0) actualizado (cache 10 s)
```

Si el admin también anda corto de XLM (fees), `curl -s "https://friendbot.stellar.org/?addr=$ADMIN"`
(friendbot) o cualquier faucet de XLM de testnet.

## Runbook: una tarea en revisión

**Síntoma.** `GET /v1/health` muestra `jobs.needsReview` mayor que cero. En el log hay una línea
`error`, `recuperación: no se pudo determinar si la transacción se aplicó…`, con el `txHash` y el
`jobId`. Quien reintenta con la key de esa operación recibe `503 TX_OUTCOME_UNKNOWN`.

**Qué significa.** El relayer firmó y envió un sobre y dejó de poder preguntar por él (estuvo
caído, o el RPC no respondía). Cuando volvió, ni el RPC ni Horizon conservaban ese hash, y la
secuencia de la cuenta firmante ya había avanzado. Pudo aplicarse o no. El relayer **no adivina**: esa
operación no se repite sola y su key sigue ocupada. El resto del servicio funciona con normalidad.

```bash
# 1. Ver la tarea: su número, el hash del sobre y su número de secuencia.
node dist/cli.js jobs list --state needs_review
#   #41  needs_review  faucet  2026-12-09T15:04:05.000Z  TX_OUTCOME_UNKNOWN
#       sobre 1: unknown  3f9c…e21a  secuencia 18749219012345

# 2. Comprobar el hash en un explorador que conserve más historia que el RPC.
#    · Aparece y fue exitosa        → se aplicó. Anota su ledger.
#    · Aparece como fallida         → no tuvo efecto (solo pagó la comisión).
#    · No aparece                   → mira el historial de la cuenta firmante: si la transacción con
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
la [auditoría](#auditoría) como `job.settled`. Si era la revocación de una credencial
(`revoke-credential`, v2), cerrarla con `--applied` deja además, en la misma transacción, su
`credential.revoked` con ese hash, y la revocación entra en el
[listado de las aplicadas](#revocar-una-credencial-v2).

**Si no puedes comprobarlo, no la cierres.** Mientras siga en revisión la operación no se repite;
cerrarla como «no aplicada» sin saberlo es lo único que puede acabar en una doble ejecución. La
excepción es el [cobro de un sobre](#el-cobro-de-sobres-del-pago-diferido-v2) (`pocket_redeem`), que el
contrato no paga dos veces: se cierra siempre con `--not-applied`.
