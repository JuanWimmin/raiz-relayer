# Modelo de amenazas de raiz-relayer

> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**

Qué promete la versión 0.6.0, ante quién, y qué no promete.

Lo que se puede comprobar con un test está escrito como una **afirmación**, con su identificador
(`TM-…`): la tabla de [Afirmaciones](#afirmaciones). Lo demás va como lo que
es: [límites](#límites) y [cosas que no se impiden](#qué-no-impide). Nadie de
fuera ha revisado este diseño ni este código.

## Qué se protege

| Qué | Por qué importa |
|---|---|
| La firma por la cuenta firmante (`RELAYER_SIGNER_SECRET`): el admin en v1, el operador en v2 | Con ella se puede hacer todo lo que los contratos le dejan a esa cuenta: en v1, todo lo del admin; en v2, lo del operador, porque la clave del admin no entra en el relayer. Es lo único que este servicio guarda de verdad: existe para que no viaje en el APK |
| La clave de los recibos del pago diferido (`RECEIPT_SIGNING_SECRET`) | Con ella se puede firmar un recibo de un bolsillo que no existe, y un comercio sin señal lo daría por bueno. No firma transacciones ni mueve fondos |
| La credencial de residente | Es intransferible y da voto en su barrio. El contrato v1 no tiene forma de retirarla; Governance de v2 deja revocarla a la autoridad de su territorio, que, en los territorios sin admin propio, es la cuenta por la que firma el relayer |
| El saldo de la cuenta firmante | El activo del faucet (USDC de testnet) y XLM para las comisiones. No es dinero, pero sin él la demo se para |
| El estado del relayer | Cupos, diario de tareas, invitaciones, auditoría e índice de eventos: de él depende que una operación no se aplique dos veces y que un código valga una sola vez |
| Los datos de quien llama | Su IP y lo que manda en cada petición ([inventario de datos](data-inventory.md)) |

## Quién actúa

| Quién | Qué tiene | Qué puede hacer |
|---|---|---|
| Cualquiera en internet | Nada: los endpoints de la app no piden credenciales | Lo que dice [Qué puede hacer cualquiera](#qué-puede-hacer-cualquiera), dentro de los cupos |
| Quien tiene un código de invitación | El código, que es al portador | Canjearlo una vez, para la dirección que quiera, en el territorio del código |
| El operador | La clave secreta de una llave de `OPERATOR_KEYS`, en su máquina | Con una llave `invites`, emitir, consultar y revocar invitaciones; con un despliegue de esquema 2, dar de alta territorios con una `registry` y revocar credenciales de residente con una `credentials`, operaciones que el relayer hace firmando por la cuenta firmante ([propósitos](operations.md#llaves-del-operador-y-sus-propósitos)). No puede firmar transacciones ni leer la base |
| Quien opera el relayer | La máquina, el volumen, `RELAYER_SIGNER_SECRET` y `RECEIPT_SIGNING_SECRET` | Todo lo que puede el relayer, firmar por la cuenta firmante sin pasar por él (en v1, la cuenta admin) y firmar el recibo que quiera. Contra esta persona no hay defensa: lo que hay es registro, la [auditoría](operations.md#auditoría) encadenada, con su punto de control en `/v1/health` |
| El RPC y Horizon de testnet | Lo que el relayer les pregunta | Se confía en lo que responden. El relayer no decide que un sobre «no se aplicó» sin una prueba suya ([cómo se decide](operations.md#cómo-se-decide-qué-pasó-con-un-sobre)) |
| Google | Las raíces de la atestación de Android, fijadas en el código, y la lista de lo que revoca, que el relayer descarga antes de firmar recibos | Se confía en que solo certifica teléfonos de verdad y en que revoca los que se rompen |
| GitHub | Actions construye y firma la imagen; GHCR la guarda | Se confía en ellos para la procedencia. Lo que puede comprobar quien recibe una versión está en [`docs/build.md`](build.md) |

## Límites

Valen para todo lo que sigue.

- **Solo testnet, sin auditoría de seguridad, no apto para dinero real.** El relayer se niega a
  arrancar con otra red, y nada de lo que hay aquí pretende ser seguridad de mainnet
  ([camino a mainnet](#camino-a-mainnet-autenticación-por-wallet)).
- **`node:sqlite` está en "release candidate" en Node 24.** No es un módulo estable. Por eso la
  versión de Node va fijada y todo el acceso a la base pasa por un solo archivo
  ([Base de datos](deployment.md#base-de-datos-sqlite)).
- **Una sola instancia por cuenta firmante. Dos instancias con volúmenes distintos no se ven entre sí.**
  Cada una llevaría sus cupos, su diario y sus invitaciones, y las dos se pisarían el número de
  secuencia. Nada en el relayer detecta a la otra.
- **El código de invitación es al portador y no prueba control de la dirección.** Quien tenga el
  código lo canjea para la dirección que quiera, y nadie comprueba que esa persona viva en el
  barrio.
- **Una vez firmado el sobre, el canje no se puede cortar.** Revocar un código, o retirar la llave
  que lo emitió, detiene el canje que todavía no ha firmado su sobre. El que ya lo firmó sigue su
  curso: si la red aplica ese sobre, la credencial queda emitida y el código, canjeado
  ([revocar](operations.md#emitir-consultar-y-revocar)).
- **La IP se seudonimiza, no se anonimiza.** Mientras existe la sal del día —dos días—, quien
  tenga la base puede deshacer el seudónimo ([lo que esto no es](data-inventory.md#lo-que-esto-no-es)).
- **El índice de eventos puede tener huecos si el relayer estuvo caído más que la retención del RPC; se reportan.**
  El RPC público de testnet conserva unos siete días. Lo que faltó ya no se puede pedir: queda
  anotado y la API lo dice ([huecos](operations.md#huecos)). Lo que cae en un hueco tampoco se
  puede conciliar: `audit reconcile` lo da como "sin cobertura", no como "cuadra".
- **No se afirma reproducibilidad bit a bit de la imagen.** Lo que se puede comprobar es de qué
  commit y de qué workflow salió ([`docs/build.md`](build.md)).
- **Con el esquema 2, de las claves del admin solo se reconoce la maestra.** El relayer no arranca
  si su clave deriva a la cuenta admin (TM-V2-06), pero no lee los firmantes de esa cuenta: una
  clave que firma por el admin sin ser su maestra no se detecta. Si esa clave figura además como
  firmante de la cuenta del operador, el relayer arranca con ella.

## Afirmaciones

Cada fila es una promesa con al menos un test que la respalda. El test lleva el identificador en
su nombre, por ejemplo `[TM-INV-06]`, y un informe cruza la tabla con el resultado de los tests:

```bash
npm run test:ci    # los tests, con su reporte JUnit en reports/junit.xml
npm run claims     # escribe reports/claims-report.json y sale con 1 si algo no cuadra
```

El informe falla si una afirmación no tiene ningún test que pase, si un test cita una afirmación
que no existe, o si un test etiquetado falla o está saltado. Corre en cada push (workflow `ci`), y
el de cada versión va adjunto a su Release, con el JUnit del que sale. La lista que lee es
[`docs/threat-model.claims.json`](threat-model.claims.json); un test comprueba que dice lo
mismo que esta tabla, palabra por palabra.

Un test que pasa demuestra lo que ese test ejercita, no más. Casi todos corren contra una red de
mentira que se comporta como se midió la de testnet; los que matan el proceso con `SIGKILL` y los
que arrancan el servidor lo hacen de verdad, pero ninguno prueba un corte de luz ni un disco que
falla.

### Invitaciones

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-INV-01 | Un código ya canjeado se rechaza y hubo una sola emisión | `test/invites/redeem.test.ts`, `test/invites/store.test.ts` |
| TM-INV-02 | Un código revocado se rechaza | `test/adversarial/canje.test.ts`, `test/cli/invites.test.ts`, `test/invites/redeem.test.ts`, `test/invites/redeemV2.test.ts`, `test/invites/store.test.ts`, `test/operator/routes.test.ts` |
| TM-INV-03 | Un código vencido se rechaza | `test/invites/redeem.test.ts` |
| TM-INV-04 | Un código mal formado se rechaza sin buscarlo en la base | `test/adversarial/canje.test.ts`, `test/invites/code.test.ts`, `test/invites/redeem.test.ts` |
| TM-INV-05 | Un código bien formado pero inexistente se rechaza | `test/invites/redeem.test.ts` |
| TM-INV-06 | Canjes concurrentes del mismo código: exactamente una emisión | `test/invites/redeem.test.ts`, `test/invites/store.test.ts` |
| TM-INV-07 | Tras N fallos desde una IP en una ventana de una hora responde 429 con `Retry-After` hasta que la ventana termina o dan las 00:00 UTC; los canjes exitosos no gastan ese cupo | `test/adversarial/operador.test.ts`, `test/invites/redeem.test.ts`, `test/rateLimit.test.ts`, `test/submit.test.ts` |
| TM-INV-08 | Emisión, revocación, canje, liberación y rechazo de un código existente dejan un evento encadenado; alterar una fila rompe la verificación; la tabla no admite `UPDATE` ni `DELETE` | `test/adversarial/operador.test.ts`, `test/audit/log.test.ts`, `test/cli/audit.test.ts`, `test/db/migrate.test.ts`, `test/invites/redeem.test.ts`, `test/invites/store.test.ts`, `test/operator/routes.test.ts` |
| TM-INV-09 | Ningún código en texto plano en reposo: base, WAL, respaldo y logs | `test/db/migrate.test.ts`, `test/invites/redeem.test.ts`, `test/invites/store.test.ts` |
| TM-INV-10 | Los códigos emitidos con una llave retirada se rechazan | `test/adversarial/canje.test.ts`, `test/invites/redeem.test.ts` |
| TM-INV-11 | El endpoint anónimo ya no emite credenciales, con o sin llaves de operador configuradas | `test/invites/redeem.test.ts`, `test/routes.test.ts` |
| TM-INV-12 | La API de emisión no recibe ni devuelve códigos, solo hashes | `test/cli/invites.test.ts`, `test/cli/invitesHttp.test.ts`, `test/operator/routes.test.ts` |

### Autoridad del operador

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-OP-01 | Sin firma, con firma inválida o con llave desconocida: 401 | `test/cli/invites.test.ts`, `test/operator/auth.test.ts`, `test/operator/merchants.test.ts`, `test/operator/routes.test.ts`, `test/operator/territories.test.ts` |
| TM-OP-02 | Un nonce repetido o un timestamp fuera de ventana se rechazan | `test/maintenance.test.ts`, `test/operator/auth.test.ts`, `test/operator/routes.test.ts`, `test/operator/territories.test.ts` |
| TM-OP-03 | Una firma válida para otra audiencia, otra ruta u otro cuerpo se rechaza | `test/adversarial/operador.test.ts`, `test/cli/invitesHttp.test.ts`, `test/operator/auth.test.ts`, `test/operator/routes.test.ts` |
| TM-OP-04 | Una llave retirada no emite ni revoca, y no puede reactivarse por configuración | `test/operator/auth.test.ts`, `test/operator/keys.test.ts`, `test/operator/routes.test.ts` |

### Durabilidad

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-DUR-01 | Migración: de vacío a la última versión; repetirla no cambia nada; un checksum alterado se detecta; una base de versión anterior migra con sus filas | `test/db/migrate.test.ts` |
| TM-DUR-02 | Cupos, idempotencia, diario, invitaciones y cursor sobreviven a un reinicio, incluido un `SIGKILL` real del proceso | `test/durability.test.ts`, `test/events/durability.test.ts`, `test/events/indexer.test.ts`, `test/events/store.test.ts`, `test/invites/redeem.test.ts`, `test/journal/requests.test.ts`, `test/journal/sigkill.test.ts`, `test/journal/store.test.ts` |
| TM-DUR-03 | Matriz de puntos de caída: como mucho una aplicación en cadena por tarea, y el reintento con la misma llave devuelve lo que pasó en la cadena | `test/journal/crashMatrix.test.ts`, `test/journal/requests.test.ts`, `test/journal/sigkill.test.ts`, `test/journal/startup.test.ts`, `test/journal/store.test.ts`, `test/maintenance.test.ts`, `test/operator/territories.test.ts` |
| TM-DUR-04 | Respaldo y restauración: la instantánea conocida verifica su checksum y deja las filas exactas esperadas | `test/adversarial/durabilidad.test.ts`, `test/db/backup.test.ts` |
| TM-DUR-05 | Nunca se construye un segundo envelope mientras el primero pueda aplicarse; "no aplicado" solo se declara con prueba | `test/adversarial/envio.test.ts`, `test/cli/redeem.test.ts`, `test/db/migrate.test.ts`, `test/journal/requests.test.ts`, `test/journal/resolve.test.ts`, `test/journal/startup.test.ts`, `test/journal/store.test.ts`, `test/reads.test.ts`, `test/routes.test.ts`, `test/submit.test.ts` |

### Cupos

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-LIM-01 | El cliente no elige su clave de IP: en modo socket las cabeceras se ignoran; en modo cabecera solo valen desde un proxy confiable | `test/adversarial/privacidad-eventos.test.ts`, `test/clientIp.test.ts`, `test/clientKey.test.ts` |

### Privacidad

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-LOG-01 | Los logs no contienen IP en claro, nombres, coordenadas ni códigos | `test/adversarial/privacidad-eventos.test.ts`, `test/invites/redeem.test.ts`, `test/pockets/gateway.test.ts`, `test/pockets/receiptsRoute.test.ts`, `test/privacy.test.ts` |
| TM-DB-01 | La base no guarda IP en claro; sales y ventanas vencidas se purgan | `test/maintenance.test.ts` |

### Índice de eventos

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-EVT-01 | Cada evento del índice se guarda una sola vez, también tras un reinicio, un `SIGKILL` o una página repetida | `test/adversarial/privacidad-eventos.test.ts`, `test/db/migrate.test.ts`, `test/events/durability.test.ts`, `test/events/indexer.test.ts`, `test/events/routes.test.ts`, `test/events/store.test.ts`, `test/maintenance.test.ts` |
| TM-EVT-02 | Lo que el índice no pudo leer consta como hueco, y la API no presenta como completo un tramo que lo tiene | `test/adversarial/privacidad-eventos.test.ts`, `test/db/migrate.test.ts`, `test/events/indexer.test.ts`, `test/events/routes.test.ts`, `test/events/store.test.ts`, `test/maintenance.test.ts` |
| TM-EVT-03 | Los decodificadores solo aceptan la forma exacta de los eventos de v1; lo que no cuadra no se guarda y queda anotado | `test/events/decode.test.ts`, `test/events/indexer.test.ts`, `test/events/routes.test.ts` |

Estas tres (`TM-EVT-…`) no vienen del plan del SOW 2: se añadieron con el índice de eventos.

### Interfaz v2

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-V2-01 | Con el esquema 2, el relayer nunca recibe ni reenvía coordenadas con más precisión que la milésima de grado | `test/merchants/register.test.ts` |
| TM-V2-02 | El nombre del comercio y sus coordenadas no aparecen en logs ni en auditoría | `test/merchants/register.test.ts` |
| TM-V2-03 | Un consentimiento fuera de la lista se rechaza, y con la lista vacía no se registra ningún comercio | `test/merchants/register.test.ts` |
| TM-V2-04 | `audit reconcile` detecta una credencial que el Governance configurado emitió por fuera del canje: la lista con su territorio, su residente, su transacción y su ledger, y sale con 1 | `test/cli/reconcile.test.ts` |
| TM-V2-06 | Con un despliegue de esquema 2, el relayer no arranca si su clave firmante deriva a la cuenta admin | `test/deployments.test.ts`, `test/startup.test.ts` |
| TM-V2-11 | `GET /v1/events` no sirve las credenciales de residente que indexa: ni sin filtro, ni con `?kind=`, ni sus fuentes, ni sus huecos | `test/events/schema2.test.ts` |
| TM-V2-12 | CORS solo en las tres lecturas públicas (`/v1/events`, `/v1/metrics/contribution` y `/v1/health`) y nunca con credenciales: ninguna otra ruta lo lleva, tampoco las que escriben ni las del operador | `test/cors.test.ts` |
| TM-V2-13 | Los decodificadores de v2 solo aceptan la forma exacta de los vectores de los contratos; lo que no cuadra no se guarda y queda anotado como hueco, y los de v1 no se aplican a los eventos de v2 ni al revés | `test/events/schema2.test.ts`, `test/events/vectors.test.ts` |
| TM-V2-14 | Aparte del contrato que lo emite, ningún evento que sirve la API lleva una dirección que no esté en sus temas o sus datos: tampoco la de quien pagó | `test/events/schema2.test.ts` |
| TM-V2-15 | La métrica del aporte cuenta cada pago del Pool configurado una sola vez y solo dice `complete: true` si la fuente cubre todo el rango sin ningún hueco | `test/events/metric.test.ts`, `test/events/store.test.ts` |
| TM-V2-21 | Revocar una credencial exige la firma de una llave `credentials` activa: sin firma, con una firma que no cuadra, con una llave retirada o que no consta, o con la de otro propósito, 401 sin leer la cadena ni firmar nada | `test/operator/credentials.test.ts` |
| TM-V2-22 | Con un despliegue de esquema 2, el canje emite la credencial con `Governance.issue_credential` desde la cuenta del operador; un territorio que no está en el Pool o una dirección que ya tiene credencial se rechazan sin gastar el código ni el cupo | `test/invites/redeemV2.test.ts` |
| TM-V2-23 | Donde el relayer no es la autoridad emisora (el territorio tiene admin propio, o el operador de Governance ya no es su cuenta), el canje y la revocación responden 403 `NOT_ISSUING_AUTHORITY` antes de firmar nada, el canje sin gastar el código, y si cambió el operador queda además un error en el log | `test/invites/redeemV2.test.ts`, `test/operator/credentials.test.ts` |
| TM-V2-24 | Cada revocación aplicada queda una sola vez en la auditoría, con su transacción, la cierre la petición, la recuperación tras un corte o quien opera, y sigue en el listado de revocaciones aplicadas cuando el diario ya borró su tarea; una que no se aplica no consta | `test/credentials/revocations.test.ts`, `test/operator/credentials.test.ts` |
| TM-V2-25 | Revocar una credencial no toca la invitación que la emitió: sigue canjeada, su código no vuelve a emitir y una credencial nueva exige otro código | `test/operator/credentials.test.ts` |

Las tres primeras llegan con el bloque R3 de la sección 8 del plan del SOW 2, el registro y la baja
de comercios:

- **TM-V2-01.** Un `latE6` o un `lngE6` en el cuerpo es `400`, aunque vengan también `latE3` y
  `lngE3`, y una coordenada con decimales también: al contrato solo llegan dos `i32` en milésimas de
  grado (unos 110 m), tal como los mandó la app. Lo que la app haga antes de redondear no lo ve el
  relayer.
- **TM-V2-02.** El test registra un comercio con un nombre y unas coordenadas centinela —con éxito,
  con un rechazo del Pool al simular, y con rechazos antes de la cola— y los busca en el log
  capturado a nivel `trace`, en la auditoría y en la base, su WAL y un respaldo. La tarea guarda la
  dirección, el territorio, la categoría y el consentimiento, y la huella de la petición es un hash
  del cuerpo. Lo único que los lleva es el **sobre firmado** del diario, en XDR: son los argumentos de
  la llamada, que tiene que poder reenviarse tal cual mientras esté en vuelo (escritura anticipada,
  D-11 del plan), y se borra con su tarea. Por eso la afirmación dice "logs y auditoría" y no "la
  base". En la cadena son públicos: el nombre en los datos del comercio y las coordenadas en el
  evento `merchant_registered`.
- **TM-V2-03.** Un consentimiento que no está en `CONSENT_HASHES` responde `422
  CONSENT_NOT_ALLOWED` sin leer la cadena ni gastar cupo; con la lista vacía, el registro responde
  `404`. El relayer comprueba que el hash sea uno de la lista, no que el comercio haya visto ese
  manifiesto: eso lo declara quien llama.

La TM-V2-04 llega con el bloque R7 de la misma sección, y es de su lista. `audit reconcile` solo
lee la base: cruza los `credential_issued` y los `credential_revoked` que el índice guardó del
Governance configurado con los canjes y las revocaciones aplicados contra ese contrato. Para
saberlo, desde el R7 la ruta guarda el Governance en la tarea, y el canje y la revocación lo anotan
al aplicarse (`contract`, en `invite.redeemed` y en `credential.revoked`). Detecta,
no impide: cuando encuentra una credencial emitida desde la cuenta del operador sin pasar por el
canje, esa credencial ya pudo votar. Y solo ve lo que vio el índice: lo que cayó en un hueco o antes
de que empezara sale "sin cobertura", y lo que emite o revoca el admin propio de un territorio no
pasa por el relayer, así que va aparte si se declara con `--admin-territory`. El test usa eventos
con la forma exacta de los vectores, leídos por los decodificadores del R6 con una red de mentira;
ninguno es de una red ([conciliar las credenciales](operations.md#conciliar-las-credenciales-v2)).

La clave del admin vive en frío y nunca va en el relayer (4.1 del plan del SOW 2): con el esquema 2
el relayer firma por la cuenta del operador. La comprobación mira si la clave deriva a la cuenta
admin, nada más; lo que no cubre está en [Límites](#límites).

Las cinco del índice de eventos de v2, la métrica del aporte y CORS (de la TM-V2-11 a la TM-V2-15)
llegan con el bloque R6 de la sección 8 del plan del SOW 2; no son de la lista de esa sección. Los
decodificadores se prueban contra copias byte a byte de los vectores de los contratos
(`test/fixtures/vectors/`), no contra eventos leídos de una red. En testnet, el relayer publicado lee
desde el 17-dic-2026 los que emiten los contratos v2. Las credenciales se indexan para `audit reconcile`
y no se sirven: juntas y decodificadas, legibles desde cualquier web, serían el censo de residentes de
cada territorio. Las demás afirmaciones de la interfaz v2 llegan con los bloques que las implementan.

Las cinco de las credenciales de v2 (de la TM-V2-21 a la TM-V2-25) llegan con el bloque R4 de la
misma sección; tampoco son de su lista. Se prueban contra una red de mentira que reproduce lo que
dice el código de Governance: quién es la autoridad de un territorio, el orden de sus comprobaciones
y sus códigos de error. En testnet se ha emitido alguna con un canje; revocar solo lo prueban los
tests. La revocación misma —que borra la credencial y baja el censo, sin tocar los votos ya dados ni el
censo de las propuestas ya creadas (D-22 del plan)— es del contrato, no del relayer
([revocar una credencial](operations.md#revocar-una-credencial-v2)).

### Pago diferido

| ID | Afirmación | Dónde se prueba |
|---|---|---|
| TM-PKT-20 | Si el relayer cae a mitad de un cobro, al volver averigua qué pasó y el sobre se paga una sola vez | `test/pockets/gateway.test.ts` |
| TM-PKT-21 | El mismo sobre, repetido o a la vez, también con otra firma válida de su llave, se cobra una sola vez y da siempre el mismo resultado, aunque el diario ya borrara la tarea | `test/pockets/gateway.test.ts` |
| TM-PKT-22 | Otro sobre de una llave que ya pagó recibe un conflicto, con el digest del que se pagó leído de la cadena, sin gastar comisión; si el nodo del RPC todavía no ha visto el pago, se pide reintentar y no se manda nada | `test/pockets/gateway.test.ts` |
| TM-PKT-23 | Un sobre malformado, de otro contrato, por encima del tope, sin una firma válida o vencido se rechaza sin firmar ninguna transacción | `test/pockets/gateway.test.ts` |
| TM-PKT-24 | Si otra cuenta cobra la llave mientras la transacción va de camino, hay un solo pago, el fallo queda en el diario y la respuesta es lo que dice la cadena: pagado si era el mismo sobre, conflicto si era otro | `test/pockets/gateway.test.ts` |
| TM-PKT-25 | Si la cuenta del relayer no puede pagar la comisión, el cobro falla sin gastar la llave, y otra pasarela cobra el mismo sobre | `test/pockets/gateway.test.ts` |
| TM-PKT-26 | Los recibos se firman solo para un bolsillo que está en la cadena, con el paquete que se anotó al abrirlo y con sus claves en su orden: sin el bolsillo, o con un paquete, una clave o un índice cambiados, no se firma ninguno | `test/pockets/receiptsRoute.test.ts` |
| TM-PKT-27 | El verificador da nivel A, nivel B o rechazado a cada vector de una raíz de prueba: límite impuesto por el hardware, por Android o ausente, reto de otro bolsillo, raíz ajena, certificado vencido, llave revocada y otra app | `test/attest/vectors.test.ts` |
| TM-PKT-28 | Las cadenas reales de los teléfonos de prueba dan su nivel con las raíces de Google, y se rechazan sin límite, para otro bolsillo, para otra app, vencidas y revocadas | `test/attest/phones.test.ts` |
| TM-PKT-29 | Si tres transacciones de una llave fallan en la cadena sin que pague, no se manda otra en 24 h, y los sobres de las demás llaves se siguen cobrando | `test/pockets/gateway.test.ts` |
| TM-PKT-30 | Con `raiz-relayer redeem` se cobra un sobre sin ningún relayer, desde cualquier cuenta con XLM y con las mismas comprobaciones, y la clave de esa cuenta no pasa por la orden | `test/cli/redeem.test.ts` |

Los números anteriores son del contrato `pocket` y los prueban sus tests, en el monorepo. Qué no
puede saber el verificador está en [Verificar la atestación de un
bolsillo](attestation.md#lo-que-no-dice).

Las del cobro (de la TM-PKT-20 a la TM-PKT-25, la TM-PKT-29 y la TM-PKT-30) se prueban contra una
red de mentira que reproduce las reglas de `redeem` en su orden, con firmas de verdad.

Qué no prometen:

- **Que el comercio cobre aquí.** La pasarela es una comodidad: puede estar caída o sin XLM. El sobre
  lo puede cobrar cualquier otra cuenta hasta que venza, también [desde una
  terminal](operations.md#cobrar-un-sobre-desde-una-terminal).
- **Que no se pierda una comisión.** Si otra cuenta cobra la llave antes, o el comercio deja de poder
  recibir con la transacción de camino, el relayer paga la de una transacción que falla.
- **Que el RPC diga la verdad.** Si un sobre está pagado o no, el relayer lo lee en él.

Qué no promete la TM-PKT-26:

- **Que el RPC diga la verdad.** El recibo repite lo que el relayer leyó en él.
- **Que la llave esté sin usar.** El recibo no lo dice, y sin señal el comercio no lo puede saber.
- **Retirar un recibo.** Los que ya se dieron valen aunque Google revoque después el teléfono.

## Abuso: qué se puede hacer y qué lo acota

Este servicio protege **una cosa**: que la clave admin no viaje en el APK. Todo lo demás son
mitigaciones de abuso, no autenticación. Desde la 0.3.0 es, sin disimulo, un **servicio público de
testnet**, como friendbot: no sabe quién llama ni comprueba que sea dueño de la dirección que envía.
Desde la 0.4.0 hay una excepción, la credencial de residente, que exige un código emitido por el
operador.

### Qué puede hacer cualquiera

Cualquiera con `curl` —no hace falta la app— puede pedir al relayer que firme como admin, dentro de
los cupos:

- **Pedir el faucet**: 20 USDC de testnet (30 en `raiz-relayer-v2`) para cualquier cuenta `G…` que exista y tenga trustline, o
  para cualquier smart account `C…` desplegada.
- **Registrar un comercio**: cualquier dirección, en cualquier barrio, con el nombre, la categoría y
  las coordenadas que quiera; queda `verified = true`. Lo que no puede es sobrescribir uno que ya
  existe (`MERCHANT_EXISTS`). Con el esquema 2, en un territorio que exista, con coordenadas en
  milésimas y con un consentimiento de la lista `CONSENT_HASHES` (TM-V2-03); el relayer no
  comprueba que el comercio lo aceptara de verdad.
- **Mover el fondo ocioso** de un barrio entre líquido y Blend (`vault/deposit`, `vault/redeem`),
  siempre dentro del colchón que impone el contrato. No puede sacarlo del protocolo. Desde la 0.5.0
  solo si quien opera la enciende (`VAULT_ENDPOINTS_ENABLED=true`): por defecto está apagada.

Con el pago diferido encendido (esquema 2), además, y sin cupo diario:

- **Cobrar un sobre.** Hacen falta un bolsillo con fondos y la firma de una de sus llaves, y el dinero
  va al comercio que nombra. Lo que pone el relayer es la comisión. Quien cobre por su cuenta una llave
  cuyo sobre acaba de mandar puede hacer que esa comisión se pierda; a él le cuesta otra. Un comercio
  también puede, y sin gastar la llave: quita su trustline con la transacción de camino y después la
  repone. Se comprobó en testnet el 27-dic-2026, y por eso hay un tope de tres por llave (TM-PKT-29).

Y sin que el relayer firme ninguna transacción, también con el pago diferido encendido:

- **Pedir los recibos de un bolsillo**, suyo o de otro. Hace falta el paquete de atestación cuyo hash
  está en la cadena. Lo que recibe es lo que dice la cadena, con el nivel de las llaves.

**Lo que ya no puede cualquiera: acuñar un residente.** Hasta la 0.3.1 bastaba un `curl` para dar a
cualquier dirección el soulbound de cualquier barrio, y un residente vota. Desde la 0.4.0 la
credencial solo se emite al canjear un [código de invitación](operations.md#invitaciones) que emitió el
operador, y para el territorio de ese código. Sigue sin ser KYC —nadie comprueba que esa persona
viva ahí—: lo que cambia es que hace falta un código, y los códigos los reparte alguien.

Tampoco hay prueba de propiedad del `address`: un tercero puede registrar como comercio una
dirección ajena antes que su dueño, y quien tiene un código de invitación puede canjearlo para la
dirección que quiera. En testnet el daño posible es una demo rota y datos basura on-chain, no
dinero.

### Qué lo acota

- **Cupos del lado del servidor** ([tabla](api.md#límites-y-cupos)):
  - por IP y minuto: 60, en cualquier ruta (los 404 también cuentan). Queda fuera lo que el
    servidor HTTP de Node corta antes de que haya una petición (HTTP mal formado, cabeceras de más
    de 16 KiB, un `CONNECT`): no cuenta, sale sin el sobre de error y no deja línea de log;
  - por IP y día: faucet 10, registro 10, vault 20. Una sola IP ya no puede agotar el cupo global
    de faucet ni de registro;
  - por IP y hora: 10 canjes de invitación rechazados; la cuenta empieza de cero a las 00:00 UTC
    ([qué no impide](#qué-no-impide));
  - por dirección: 1 faucet cada 10 min, un soulbound por dirección (`ALREADY_RESIDENT`; con v1,
    para siempre: nunca se re-mintea; con v2, una credencial a la vez, y otra solo después de
    revocada y con otro código) y un comercio por dirección (`MERCHANT_EXISTS`);
  - globales por día: faucet 50, registro 20, credenciales 20, vault 20. Son el techo de lo que el
    relayer firma en un día, lo pida quien lo pida: 1 000 USDC de faucet, 20 comercios, 20
    residentes. El cobro de sobres no tiene cupo diario, que dejaría a los comercios sin cobrar. Lo
    acota que alguien pagó por abrir el bolsillo, que cada llave paga una vez y que, si no llega a
    pagar, lo más que le cuesta al relayer son tres transacciones fallidas al día.
- **La credencial de residente exige una invitación** ([Invitaciones](operations.md#invitaciones)):
  - el endpoint anónimo está cerrado, con llaves de operador configuradas o sin ellas;
  - un código vale una vez: canjes simultáneos del mismo código acaban en una sola emisión, y uno
    ya canjeado, revocado, vencido o de una llave retirada se rechaza;
  - emitir y revocar códigos exige la firma de una llave del operador, atada a ese despliegue, a esa
    ruta y a ese cuerpo, y que no se puede repetir; el relayer solo tiene la clave pública;
  - los códigos no están en reposo en ninguna parte del servidor: la base guarda su hash, y ni los
    logs ni la auditoría llevan el código;
  - emisión, revocación y canje quedan en un registro de solo inserción, encadenado.
- **Con v2, revocar una credencial exige otra llave** ([Revocar una credencial](operations.md#revocar-una-credencial-v2)):
  la firma de una llave `credentials`, que no sirve en ninguna otra ruta, y las de invitaciones o
  registro no sirven en esta (TM-V2-21). El relayer solo emite y revoca donde Governance lo deja,
  en los territorios sin admin propio; si el operador de Governance deja de ser su cuenta, no
  emite ni revoca nada y lo dice (TM-V2-23). Cada revocación aceptada y cada una aplicada quedan
  en la auditoría (TM-V2-24).
- **La clave de IP no la elige el cliente.** De dónde sale es [configuración explícita](data-inventory.md#la-ip-del-cliente):
  la dirección de la conexión o, detrás de un proxy, una cabecera que solo se acepta si la conexión
  viene de ese proxy. Ninguna otra cabecera cuenta (`X-Forwarded-For` tampoco) y Fastify corre sin
  `trustProxy`. IPv6 se agrupa por /64.
- **Los cupos sobreviven a un reinicio.** Están en la base de datos y se consumen en una
  transacción: reiniciar el relayer —o tumbarlo— no devuelve cupo a nadie.
- **Una operación no se aplica dos veces porque el relayer se caiga.** Cada sobre se escribe en el
  [diario](operations.md#diario-de-tareas) antes de enviarse y no se firma otro mientras no se sepa qué pasó con
  él; un reintento con la misma `idempotency-key` devuelve lo que pasó en la cadena.
- **El faucet exige que el destino exista en la red.** Una `G…` tiene que estar creada (friendbot)
  y con trustline; una `C…` tiene que estar **desplegada** (`404 ACCOUNT_NOT_FOUND` si no). Derivar
  direcciones de contrato es gratis; desplegarlas cuesta XLM y una transacción por dirección, así
  que no sirven para rotar destinos y saltarse la ventana por address.
- **Lista blanca de 6 contratos** (los 5 de RAÍZ + el SAC de USDC que exige el faucet; el SOW
  decía "5", la desviación es esta), y `pocket` si está configurado: `submit()` rechaza cualquier otro `contractId`. El relayer no
  es un firmante genérico: solo construye las operaciones de arriba, con argumentos validados (zod
  estricto, body ≤ 8 KB) y `verified` / `admin` fijados por el servidor.
- **CORS solo en tres lecturas, y solo JSON.** Con un despliegue v2, `GET /v1/events`,
  `GET /v1/metrics/contribution` y `GET /v1/health` llevan `Access-Control-Allow-Origin: *` y
  contestan su preflight con `GET, HEAD`, nunca con `Access-Control-Allow-Credentials`: son datos
  públicos que el panel de la métrica lee desde el navegador. Ninguna otra ruta emite cabeceras
  `Access-Control-*` ni responde al preflight (TM-V2-12; con un despliegue v1, ninguna), y un body
  solo se interpreta si llega como `application/json`, el tipo que obliga al navegador a hacer ese
  preflight. Una web de terceros no puede usar los navegadores de sus visitantes para repartir
  escrituras entre muchas IP, ni leer lo que responden las demás rutas. La app nativa no necesita
  CORS.
- **Anti doble gasto** en el pipeline: reenviar el mismo envelope siempre es seguro; solo se
  reconstruye con secuencia nueva si la tx anterior es `NOT_FOUND` y su `maxTime` venció, o si se
  aplicó con fallo. Tras un `maxTime` vencido, el sobre nuevo no sale en la misma petición: el
  [diario](operations.md#diario-de-tareas) no admite otro mientras no pruebe él la caducidad, y lo
  firma el reintento del cliente. Un `ERROR` en el envío no reconstruye nunca. `txBadSeq`,
  `txTooLate` y `txInsufficientFee` no cuentan como rechazo (es lo que puede recibir una segunda
  entrega de un sobre que ya entró: stellar-core mira el límite de su cola y el `maxTime` antes que
  la secuencia), ni un estado de envío que el SDK no conozca: en esos casos se pregunta por el hash.
- **La clave que firma solo está en env** (`RELAYER_SIGNER_SECRET`, o `RELAYER_ADMIN_SECRET`, su
  nombre hasta la 0.4.0); al arrancar el proceso verifica on-chain que esa clave puede firmar por
  la cuenta firmante (el admin en v1, el operador en v2) y se niega a arrancar si no. Con un
  despliegue de esquema 2 se niega también si la clave es la del admin (TM-V2-06). Los logs no
  llevan secretos, cabeceras ni cuerpos ([qué se escribe](data-inventory.md#qué-se-escribe-en-los-logs)).
- **La clave maestra del admin estuvo expuesta, y se rotó.** La clave maestra de la cuenta admin
  estuvo embebida en el APK 0.1.0 de la app (`DEMO_ADMIN_SECRET`): quien tuviera ese APK podía
  extraerla y firmar como admin del protocolo. El **2026-10-04 se rotó**: la cuenta admin conserva
  su dirección (`GBLS7PL5…`, la que guardan los contratos), la clave maestra queda con **peso 0**
  —ya no autoriza nada— y el relayer firma con un firmante nuevo (`GB42NCO6…`) que nunca estuvo en
  un APK. La rotación corta el acceso de ahí en adelante; no deshace lo que se hubiera firmado con
  la clave vieja mientras fue válida (el historial de la cuenta es público en Horizon).
  Procedimiento: [runbook](operations.md#runbook-rotación-de-la-clave-del-admin).

### Qué NO impide

- **Un atacante con muchas IPs.** Los cupos por IP reparten el servicio entre redes distintas; no
  frenan a quien tiene varias (VPN, proxies; un `/48` de IPv6 son 65 536 claves). Con cinco IPs se
  agota el faucet del día y con dos, el registro. Lo único que no puede superar son los
  cupos globales: el daño de un día tiene techo, pero ese día los usuarios legítimos se quedan sin
  servicio. Es una denegación barata.
- **Vaciar el faucet.** 50 faucets diarios son 1 000 USDC, lo que aporta un re-fondeo: con abuso
  sostenido la cuenta firmante se queda sin USDC y hay que rellenarla a mano
  ([runbook](operations.md#runbook-re-fondear-el-faucet)).
- **Comercios falsos.** Hasta 20 al día.
- **Ocupar la cola cobrando sobres propios.** Las transacciones salen de una en una. Quien abra
  bastantes bolsillos y mande sus sobres sin parar deja a los demás con `QUEUE_FULL` mientras le duren,
  a 16 sobres por bolsillo. El límite por IP y minuto no lo impide: deja pasar 60, y la cola cobra unos
  12. Quien tenga un sobre que cobrar no depende de este relayer: puede cobrarlo con otra cuenta.
- **Un código en manos de otra persona.** El código es al portador: quien lo tenga —porque se lo
  reenviaron, lo fotografió o lo encontró— lo canjea para su dirección, y el contrato v1 no tiene
  forma de retirar un soulbound. Con v2 el operador puede revocar esa credencial después, pero lo
  que votó mientras tanto queda (D-22). Tampoco se comprueba que la dirección sea de quien canjea.
- **Un operador que emite de más, o su llave en otras manos.** Quien tiene la clave secreta de una
  llave activa emite los códigos que quiera, hasta el cupo de credenciales del día. La auditoría lo
  deja escrito; no lo impide. Si la llave se compromete hay que
  [retirarla](operations.md#si-la-llave-del-operador-se-compromete).
- **Una llave `credentials` en otras manos (v2).** Revoca las credenciales que quiera de los
  territorios sin admin propio: las revocaciones no tienen cupo diario, como las altas de territorio. Cada
  una queda en la auditoría con la llave que la firmó, y se deshace volviendo a emitir, con códigos
  nuevos; los votos que esas personas ya dieron no se pierden, pero no votan en las propuestas
  creadas antes de recibir la credencial nueva (D-22). Se retira como las demás.
- **Emitir o revocar desde la cuenta del operador sin pasar por el relayer (v2).** Quien tenga una
  clave que firme por esa cuenta —la del relayer u otra que la cuenta acepte— puede llamar a
  `issue_credential` y a `revoke_credential` del Governance directamente, sin canje ni petición
  firmada. `audit reconcile` lo detecta después (TM-V2-04, para la emisión), si el índice vio el
  evento; no lo impide, y lo que se votó mientras tanto queda. Qué hacer:
  [conciliar las credenciales](operations.md#conciliar-las-credenciales-v2).
- **Repetir una petición del operador si el reloj del relayer retrocede.** El nonce de una petición
  aceptada se guarda al menos diez minutos, contados con el reloj del relayer. Con un reloj que
  solo avanza eso basta: cuando el nonce se borra, el timestamp firmado ya quedó fuera de la
  ventana de 120 segundos. Pero el relayer no recuerda la hora más alta que ha visto: si, después
  de borrarse el nonce, su reloj vuelve a menos de dos minutos de la hora firmada —lo que exige
  retroceder al menos seis minutos (ocho si la petición se firmó con los dos relojes en hora), y
  más cuanto más tarde llegue la purga, que corre cada hora—, quien haya capturado esa petición
  entera puede presentarla otra vez, una por cada retroceso. Solo esa, tal cual: no puede cambiarle un byte ni firmar otra. Una revocación
  de todo (`--all`) o de lo que emitió una llave alcanzaría también lo emitido después; una emisión
  repetida no emite dos veces; una consulta devuelve metadatos, nunca códigos. La revocación de una
  credencial (v2) nombra una dirección, no una credencial: repetida, revocaría la que esa dirección
  tenga entonces, también una que se le haya vuelto a emitir después.
- **Bloquear los canjes de una red.** Diez canjes rechazados en una hora —códigos inventados, pero
  bien formados— dejan a esa IP, y a todos los que salen por ella, sin poder canjear hasta que pase
  la hora o den las 00:00 UTC.
- **Pasar del cupo de canjes rechazados al cruzar la medianoche.** Ese cupo se cuenta por el
  seudónimo de la IP, que cambia cada día: a las 00:00 UTC la cuenta empieza de cero aunque la hora
  no haya terminado. En la ventana de una hora que cruza la medianoche una IP puede llegar al doble
  del cupo —20 rechazos con el valor por defecto—, y como cada ventana es fija y empieza en el
  primer rechazo, en una hora de reloj que cruce la medianoche caben hasta 29. El `Retry-After` de
  un `429` puede anunciar más espera de la que queda. Con códigos de 95 bits de azar, eso no acerca a nadie a adivinar uno. Contarlo con
  algo más estable que el seudónimo del día obligaría a guardar de cada IP un identificador que
  dura más que su sal, contra TM-DB-01.
- **Una auditoría reescrita por quien tiene el archivo.** La cadena detecta una fila alterada,
  quitada de en medio o añadida fuera de ella (con un `id` menor que 1); quien puede escribir en la
  base puede recalcularla entera o recortarla por el final, y eso solo se nota contra un
  [punto de control](operations.md#auditoría) guardado fuera.
- **Dejar sin evento los rechazos de una llave del operador.** Una petición de operador rechazada
  queda en la auditoría solo si nombra una llave que consta, y hasta 20 por llave y hora, para que
  desde fuera no se pueda inflar la tabla. Ese tope lo gasta cualquiera que conozca el id de una
  llave, sin tener su clave: bastan veinte peticiones que la nombren con una firma inventada. Lo
  que se le rechace a esa llave hasta que termine la hora —también la repetición de una petición
  capturada— responde `401` y queda en el log con su motivo, pero no en la auditoría. No sirve
  para emitir ni para revocar, y no toca los eventos que ya están ni los de lo que sí se acepta.
  De paso, el `audit.count` de `/v1/health` sube con cada rechazo auditado: desde fuera se puede
  saber si un id de llave consta, aunque el `401` sea siempre el mismo.
- **Hacer trabajar al relayer con la atestación de un bolsillo.** Mientras un bolsillo no tenga
  recibos, cada petición con su paquete descarga la lista de Google (unos 190 KB) y comprueba hasta
  16 cadenas de certificados. Quien abra un bolsillo con llaves que no valen puede repetirla. Solo lo
  acota el cupo por IP y minuto.
- **Gastar el cupo de vault desde una sola IP.** Su cupo por IP es igual al global por defecto
  (20): una IP puede consumir las operaciones del día y dejar la pantalla Yield sin poder mover
  fondos hasta las 00:00 UTC. No se pierde nada, pero se bloquea.
- **Gastar cupo con peticiones que fallan.** Lo que se rechaza al simular la transacción consume
  cupo igualmente ([Límites y cupos](api.md#límites-y-cupos)): 10 registros en un barrio que no existe
  responden `404` y aun así agotan el cupo de registro de esa IP; desde dos IPs, el global del día.
  El cupo de credenciales no se gasta así: solo lo consume un canje con un código válido. Con el
  esquema 2 el registro tampoco: lee antes el territorio y el comercio, y un territorio que no
  existe o un comercio que ya está responden sin gastar cupo.
- **Un consentimiento que nadie dio.** Con el esquema 2 el relayer comprueba que el hash del
  consentimiento sea uno de la lista, no que el comercio haya visto el manifiesto: cualquiera que
  conozca un hash publicado registra con él la dirección que quiera. La baja, en cambio, está al
  alcance del propio comercio desde su billetera, y del operador.
- **Redes compartidas.** El cupo por IP es por red, no por persona: tras una NAT grande, un usuario
  honesto puede encontrarse el cupo gastado por sus vecinos (y los 60/min, compartidos).
- **Lo que sigue en memoria.** El limitador de 60 por minuto se pierde con un reinicio: su ventana
  dura menos que un arranque.
- **Repetir una operación sin `idempotency-key`.** Sin key, el relayer no puede saber que dos
  peticiones iguales son la misma: se ejecutan las dos (y las acotan los cupos).
- **Un sobre del que nadie puede decir qué pasó.** Si el relayer está caído más tiempo del que el
  RPC y Horizon conservan su historia, la operación queda [en revisión](operations.md#runbook-una-tarea-en-revisión)
  hasta que la cierre una persona.
- **Un envío repetido por el camino mientras cambia la configuración de la red.** Si algo entre el
  relayer y el nodo entrega dos veces el mismo envío, y entre las dos entregas una actualización de
  la red cambia los límites o los precios de los recursos de Soroban (con un `resourceFee` que se
  queda corto la red contesta `txSorobanInvalid`) o las claves congeladas, la respuesta a la
  segunda puede ser un rechazo que el relayer se cree ([detalle](operations.md#lo-que-esto-no-hace)).
- **Un envío repetido que llega a un nodo rezagado.** Si la segunda entrega va a un nodo que aún no
  ha aplicado los últimos ledgers, y en ellos cambió el saldo o los firmantes de la cuenta firmante,
  ese nodo puede contestar `txInsufficientBalance` o `txBadAuth` a un sobre que otro nodo ya
  aceptó: el relayer se lo cree, y un reintento con la misma llave firmaría otro sobre
  ([detalle](operations.md#lo-que-esto-no-hace)).
- **Que otra web lea las lecturas públicas desde el navegador de sus visitantes.** Con CORS en
  `GET /v1/events`, la métrica y `/v1/health`, cualquier página puede pedirlas y leer la
  respuesta; es a propósito, porque son datos públicos. Cada petición sale de la IP de quien
  visita esa página y gasta el cupo por minuto de esa IP, no el de otras.
- **Hacer el censo de residentes desde la cadena.** Las credenciales no salen por
  `GET /v1/events` (TM-V2-11), pero sus eventos son públicos en la cadena: quien los lea del RPC
  sabe qué direcciones tienen credencial en cada territorio. El relayer solo evita servirlo hecho.
- **Una métrica que el RPC no le dio entera al índice.** La métrica del aporte cuenta lo que el
  índice tiene, y el índice [confía en el RPC](operations.md#lo-que-esto-no-hace): si el RPC omitiera
  un pago, `complete` seguiría en `true`. Lo que lo detecta es el job `metric`, que recalcula el
  número desde la cadena con un script que no es el relayer.
- **Relacionar las peticiones de un mismo día.** El seudónimo de una IP es estable durante el día
  UTC: quien lea los logs sabe que dos peticiones vinieron de la misma red, aunque no de cuál. Y
  mientras la sal existe, quien tenga la base puede [deshacer el seudónimo](data-inventory.md#lo-que-esto-no-es).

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
