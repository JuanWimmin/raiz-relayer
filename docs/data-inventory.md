# Inventario de datos de raiz-relayer

> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**

Qué datos pasan por el relayer 0.6.0, cuáles guarda, dónde, cuánto tiempo y quién puede verlos.
Cubre el relayer: su base, sus logs y lo que manda a la cadena. Lo que guardan la app y los
contratos por su cuenta no está aquí.

## En corto

- **No hay cuentas de usuario.** El relayer no pide ni guarda nombres de personas, correos,
  teléfonos ni documentos.
- **De quien llama** conoce dos cosas: su IP, que usa en memoria y no guarda (guarda un seudónimo
  que cambia cada día), y la dirección de Stellar que viene en la petición, que es pública.
- **De un código de invitación** guarda su hash, nunca el código.
- **De un pago** que indexa no guarda quién pagó; guarda el hash de la transacción, que es pública.
- **Lo que el relayer manda a la cadena es público y no se borra:** el nombre, la categoría y las
  coordenadas de un comercio, y que una dirección es residente de un territorio. Eso no depende de
  este servicio ni de lo que conserve su base.

## Lo que entra en una petición

| Ruta | Qué manda el cliente | Qué queda en el relayer | Qué va a la cadena |
|---|---|---|---|
| `POST /v1/faucet` | una dirección | la dirección, en la tarea y en su cupo | un pago del activo del faucet (USDC con el esquema 1) a esa dirección |
| `POST /v1/register-merchant` (esquema 1) | dirección, barrio, nombre, categoría y coordenadas del comercio | todo eso, en la tarea y en su sobre firmado, hasta que la tarea se borra | todo eso, en el contrato Pool: público |
| `POST /v1/register-merchant` (esquema 2) | dirección, territorio, nombre (opcional), categoría, coordenadas en milésimas y el hash del consentimiento | en la tarea, la dirección, el territorio, la categoría y el consentimiento, y un hash del cuerpo entero; el nombre y las coordenadas, **solo** en su sobre firmado, hasta que la tarea se borra. El evento de auditoría, con la dirección, el territorio, el consentimiento y la tarea, **sin** el nombre ni las coordenadas | todo eso, en el contrato Pool: público. Las coordenadas y el consentimiento, también en el evento `merchant_registered` |
| `POST /v1/operator/merchants/deregister` (esquema 2) | la dirección de un comercio; la firma del operador | la dirección, en la tarea y en su sobre firmado, hasta que la tarea se borra; el evento de auditoría, con el id de la llave | la baja del comercio y el evento `merchant_removed`: público |
| `POST /v1/invites/redeem` | un código y una dirección | el hash del código (ya estaba), la dirección, el territorio y la transacción; **no** el código | la credencial de residente de esa dirección en ese territorio: pública |
| `POST /v1/vault/deposit` y `POST /v1/vault/redeem` | un barrio y un monto, o las participaciones que se rescatan | eso mismo, en la tarea | el movimiento del fondo de ese barrio |
| `/v1/operator/invites*` | hashes de códigos, un territorio, un vencimiento; la firma del operador | las invitaciones y el evento de auditoría, con el id de la llave que firmó | nada |
| `POST /v1/operator/territories` (esquema 2) | el id y el nombre de un territorio; la firma del operador | el id y el nombre, en la tarea y en su sobre firmado, hasta que la tarea se borra; el evento de auditoría, con el id de la llave y del territorio, **sin** el nombre | el territorio y su nombre, en el contrato Pool: público |
| `POST /v1/operator/credentials/revoke` (esquema 2) | una dirección; la firma del operador | la dirección, el territorio de su credencial y cuándo se emitió, en la tarea y en su sobre firmado, hasta que la tarea se borra; los dos eventos de auditoría (aceptada y aplicada), con el id de la llave, eso mismo y la transacción | la revocación de la credencial de esa dirección, en el contrato Governance: pública |
| `POST /v1/pockets/:id/receipts` (esquema 2) | el identificador de un bolsillo y el paquete con la atestación de sus llaves: certificados que da el teléfono, con su versión de Android y sus parches | los recibos: el bolsillo, y de cada llave el índice, el nivel y la firma. **No** el paquete ni nada de los certificados | nada |
| `POST /v1/envelopes` (esquema 2) | los campos de un sobre del pago diferido: el bolsillo, la llave, el comercio, el monto, si lleva aporte y la firma | el bolsillo y la llave en la tarea, y todos en su transacción firmada, hasta que la tarea se borra. Después, el digest del sobre y la transacción que lo cobró | el pago al comercio, en el contrato `pocket` y en el Pool: público |
| Cualquiera | la IP de la conexión y la cabecera `idempotency-key`, si la manda | el seudónimo del día de la IP; la `idempotency-key`, en la tarea | nada |

La `idempotency-key` la elige el cliente y se guarda tal cual mientras dure la tarea: no conviene
poner en ella nada que identifique a una persona.

## Lo que queda en la base

La base es un archivo de SQLite en el volumen del relayer, sin cifrar. La ve quien tiene acceso a
esa máquina o a un respaldo.

| Tabla | Qué guarda | De personas | Cuánto dura |
|---|---|---|---|
| `quota_windows` | Un contador por cupo y por a quién se le cuenta | La dirección de Stellar (cupo del faucet por dirección) o el seudónimo del día de una IP. Los contadores globales y los de una llave del operador no llevan nada de nadie | Hasta que vence su ventana: diez minutos, una hora o el día UTC, más la hora que puede tardar la purga |
| `daily_salts` | La sal con la que se calculan los seudónimos de cada día | Con ella se puede deshacer un seudónimo de ese día | Dos días: la de hoy y la de ayer |
| `jobs` | Una fila por operación aceptada: el tipo, la entrada ya validada, la huella de la petición (un hash), la `idempotency-key`, el estado y el resultado. En un canje y en la revocación de una credencial, también el contrato Governance contra el que se hacen | La dirección; en el registro de un comercio con el esquema 1, su nombre, categoría y coordenadas; con el esquema 2, la categoría, el territorio y el consentimiento, **sin** el nombre ni las coordenadas; en un canje, el id de la invitación y la dirección, nunca el código; en la revocación de una credencial, la dirección, su territorio y cuándo se emitió. En el cobro de un sobre, el bolsillo y la llave. En el alta de un territorio, su id y su nombre (no son de personas) | 24 h desde que la tarea termina (`IDEMPOTENCY_TTL_MS`). Las abiertas y las que están en revisión no se borran solas |
| `job_attempts` | Cada sobre firmado, con su hash y su número de secuencia | Lo mismo que su tarea: el sobre lleva los argumentos de la operación. En el registro de un comercio con el esquema 2, también el nombre y las coordenadas, que la tarea no guarda | Se borra con su tarea |
| `invites` | Por invitación: el hash del código, el territorio, el lote, la llave que la emitió, sus fechas y su estado; si se canjeó, la dirección, la transacción y el ledger | Que una dirección canjeó una invitación de un territorio (lo mismo que dice la cadena) | No se borra |
| `operator_keys` | El id y la clave pública de cada llave del operador, y si está retirada | Nada: son claves públicas | No se borra |
| `operator_nonces` | El nonce de cada petición del operador que se aceptó | Nada | Diez minutos |
| `audit_events` | Altas y retiros de llaves del operador, emisiones, revocaciones, reservas, canjes, liberaciones, rechazos de códigos que existen, peticiones del operador rechazadas, altas de territorios aceptadas, registros y bajas de comercios aceptados (v2), revocaciones de credenciales aceptadas y aplicadas (v2) y cierres manuales de tareas, encadenados. El canje y la revocación aplicada llevan además el contrato Governance contra el que se hicieron | El id de la llave que firmó; en un canje, la dirección y la transacción; en un registro o una baja de un comercio, su dirección (y en el registro, el territorio y el hash del consentimiento); en la revocación de una credencial, la dirección, su territorio, cuándo se emitió y la transacción. De un rechazo, **no** la dirección que lo intentó. Nunca un código ni su hash, ni el nombre ni las coordenadas de un comercio | No se borra, y la tabla no admite `UPDATE` ni `DELETE` |
| `event_sources`, `events`, `event_gaps` | Los pagos del Pool y las ejecuciones del Treasury, tal como están en la red, y los tramos que no se pudieron leer. Con un despliegue v2, también las credenciales que emite y revoca Governance | De un pago: el comercio, el monto (en v2, el precio, el aporte y si estaba encendido), la propina en v1, el territorio y el hash de la transacción, **sin la dirección de quien pagó** (en la red, una transacción v1 sí la dice). De una ejecución: la propuesta, el monto y el destinatario. De una credencial: la dirección del residente, su territorio y la fecha de emisión; no sale por ninguna ruta | No se borra |
| `pocket_receipts` | Los recibos del pago diferido que firmó el relayer, uno por llave de cada bolsillo: el contrato, el bolsillo, la clave que lo firmó, el nivel, el ledger en el que se leyó, la firma y cuándo | El identificador del bolsillo lleva a la transacción que lo abrió, y con ella a la cuenta que puso los fondos. En la red son públicas las dos | No se borra |
| `pocket_settlements` | Los sobres del pago diferido que cobró el relayer: el digest de cada uno, la transacción, el ledger y cuándo | La transacción dice el bolsillo, el comercio y el monto. En la red es pública | No se borra |
| `schema_migrations` | Qué migraciones se aplicaron, con su checksum | Nada | No se borra |

Lo vencido lo borra una pasada de mantenimiento, al arrancar y después cada hora, haya tráfico o
no. La base corre con `secure_delete`: lo borrado se sobrescribe con ceros dentro del archivo, y la
misma pasada vacía el WAL.

**Los respaldos conservan lo que había.** Una instantánea —las de `backup` y las automáticas
`pre-migrate` y `pre-restore`— guarda todo lo anterior tal como estaba cuando se sacó, y nadie la
purga. Lo mismo una base dañada que `restore` apartó (`<base>.damaged-<fecha>`, con su `-wal` y su
`-shm`). Quien quiera mantener esos plazos tiene que borrar las suyas.

**Lo que no se borra** —invitaciones, auditoría, índice de eventos, recibos y cobros— es el registro de
a quién se le emitió una credencial y con qué invitación (con v2, también a quién se le revocó), una
copia de eventos que ya son públicos, qué recibos firmó el relayer y qué sobres cobró. No hay
un procedimiento para borrar la fila de una persona: la tabla de auditoría no lo admite, y la
credencial seguiría en la cadena.

## La IP del cliente

El relayer usa la IP de quien llama para una sola cosa: repartir los cupos entre redes. No la guarda
y no la escribe en ningún log.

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
falla si en lo escrito aparece la IP, el nombre o una coordenada. Con el esquema 2 lo hace otro, que
busca además en la auditoría y en la base (TM-V2-02, en el [modelo de amenazas](threat-model.md#interfaz-v2)).

De los recibos de un bolsillo el log lleva los niveles y los avisos, y no dice qué bolsillo es. Su
identificador lleva a la cuenta que lo abrió, y al lado del seudónimo de la IP diría desde qué red
se conecta. Hay un test que lo busca (TM-LOG-01).

El cobro de un sobre deja el hash de su transacción, como los demás envíos. No dice de qué petición
es, ni qué bolsillo, qué comercio o qué sobre. Pero el hash es público, y en un explorador están los
tres; y con poco tráfico, la hora basta para saber qué petición lo pidió.

### Lo que esto no es

- **Es seudonimización, no anonimato.** Mientras existe la sal de un día —dos días— quien tenga la
  base puede probar las 2^32 direcciones IPv4 y dar con la que produce un seudónimo. Lo que se gana
  es otra cosa: un log o un respaldo filtrados no traen direcciones, y pasados dos días el vínculo
  ya no se puede reconstruir.
- **Los respaldos conservan lo que había.** Una instantánea (`backup`, y las automáticas
  `pre-migrate` y `pre-restore`) guarda las sales y los seudónimos del momento en que se sacó, y
  nadie las purga. Lo mismo una base dañada que `restore` apartó (`<base>.damaged-<fecha>`). Quien quiera mantener el plazo de dos días tiene que borrar las suyas.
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

De dónde sale la IP —la conexión o una cabecera que escribe un proxy de confianza— es
configuración: [Detrás de un proxy](deployment.md#detrás-de-un-proxy-de-dónde-sale-la-ip-del-cliente).

## Lo que sale del relayer

- **Hacia el RPC y Horizon de testnet:** las transacciones que firma y las consultas que hace
  (cuentas, contratos, hashes). Esos servicios ven la IP del relayer, no la del cliente.
- **En las respuestas:** `GET /v1/health`, `GET /v1/events` y `GET /v1/metrics/contribution` son
  públicos y no llevan datos de quien llama; con un despliegue v2 cualquier web puede leerlos desde
  el navegador (CORS). Las credenciales de residente que indexa el relayer no salen por ninguno.
  Las rutas del operador devuelven metadatos de las invitaciones —estado, lote,
  vencimiento y, si se canjeó, la dirección y la transacción—, nunca códigos.
- **En la terminal de quien opera, con `audit reconcile`:** de cada credencial que no cuadra o que
  lista aparte, la dirección del residente, el territorio, la transacción y el ledger, lo mismo que
  dice la cadena; de una tarea en curso, además su número. Nunca un código de invitación ni su hash.
  Sale por la salida estándar de la orden, no por el log del relayer: si se guarda, cuánto dura lo
  decide quien la corre ([conciliar las credenciales](operations.md#conciliar-las-credenciales-v2)).
- **En la terminal de quien opera, con `audit ttl-list`:** la dirección de cada residente con una
  credencial viva, junta en una lista para la CLI de TTL del monorepo. Es lo que dice la cadena,
  pero junto abarata el censo de un territorio: sale por la salida estándar de la orden, no por el
  log del relayer ni por ninguna ruta, y cuánto se guarda lo decide quien la corre
  ([la lista de credenciales](operations.md#la-lista-de-credenciales-para-la-cli-de-ttl-v2)).
- **Hacia Google, con los recibos y con `attest verify`:** la descarga de su lista de certificados
  revocados. Google ve la IP del relayer, o la de quien corre la orden, y nada del teléfono, de la
  llave ni del bolsillo ([verificar la atestación](attestation.md)).
- **En los logs:** lo que dice la tabla de arriba, a la salida estándar del proceso. Dónde acaban y
  cuánto se conservan lo decide quien opera el relayer; con `compose.yaml`, en los archivos de log
  de Docker de esa máquina, hasta 50 MB.
- **A nadie más.** El relayer no manda telemetría ni usa otros servicios.
