# Política de seguridad

`raiz-relayer` es software de prueba: **solo testnet, sin auditoría de seguridad y no apto para dinero real**. Aun así, queremos saber de cualquier fallo.

## Cómo reportar una vulnerabilidad

Usa el reporte privado de GitHub: pestaña **Security** de este repositorio → **Report a vulnerability**, o directamente <https://github.com/JuanWimmin/raiz-relayer/security/advisories/new>.

No abras un issue público ni un PR con los detalles antes de que haya un arreglo publicado.

Incluye, si puedes:

- versión o commit afectado;
- pasos para reproducirlo, o una prueba de concepto contra testnet o contra una instancia local;
- qué permite hacer (por ejemplo: gastar el cupo de otros, emitir una credencial sin código, leer un dato que debía estar protegido).

## Qué puedes esperar

- Acuse de recibo en un plazo de 5 días hábiles.
- Una primera evaluación en 10 días hábiles: si lo consideramos una vulnerabilidad, qué alcance tiene y qué pensamos hacer.
- Crédito en la nota de la versión que lo corrija, salvo que prefieras no aparecer.

No hay programa de recompensas.

## Alcance

Dentro del alcance:

- el código de este repositorio en `main` y en la última versión etiquetada;
- la imagen publicada de esa versión;
- la instancia pública de demostración, solo con pruebas que no la dejen fuera de servicio ni agoten sus cupos para los demás.

Fuera del alcance:

- la red de pruebas de Stellar, su RPC público y Horizon;
- los contratos de RAÍZ (repositorio [`Protocolo_Raiz`](https://github.com/JuanWimmin/Protocolo_Raiz), que tiene su propia política);
- ataques de denegación de servicio por volumen contra la instancia pública.

## Versiones con soporte

Solo la última versión etiquetada recibe correcciones de seguridad.

## Secretos

Si encuentras una clave privada, un token o cualquier credencial en el repositorio, en su historia, en una imagen o en un log público, repórtalo por la misma vía. No la uses.
