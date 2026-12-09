# El código de invitación: formato `raiz-invite-v1`

> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**

La especificación del código con el que se obtiene la credencial de residente. Es la referencia
para el relayer (`src/invites/code.ts`) y para la app, que tiene que validar el código en el
teléfono antes de enviarlo. Cómo se emiten, se reparten y se revocan los códigos está en
[Invitaciones](operations.md#invitaciones).

**El código de invitación es al portador y no prueba control de la dirección.** Quien lo tenga lo
canjea, una vez, para la dirección que quiera.

## Forma

Veinte símbolos del alfabeto Crockford base32, que se muestran en cuatro grupos de cinco:

```
04HMA-SW9NF-6YY09-38NKM
```

| | |
|---|---|
| Alfabeto | `0123456789ABCDEFGHJKMNPQRSTVWXYZ`: sin `I`, `L`, `O` ni `U`, que se confunden al leer o al dictar |
| Símbolos de datos | 19, de cinco bits cada uno: 95 bits de un generador criptográfico |
| Símbolo de control | 1, el último: Luhn mod 32 sobre los 19 de datos |

Con 95 bits de azar, adivinar un código o invertir su hash no es viable, aunque la base se filtre.
Por eso el hash no lleva un secreto del servidor.

## Generar

De 12 bytes de azar se toman los 95 bits altos —se descarta el bit más bajo— y se leen de cinco
en cinco, del más alto al más bajo: cada grupo es un símbolo del alfabeto. Al final va el símbolo
de control.

Los códigos los genera el CLI del operador en su máquina. El relayer nunca recibe uno al emitirlo:
recibe su hash.

## Símbolo de control

Luhn mod 32, sobre los 19 símbolos de datos, de derecha a izquierda:

```
factor = 2; suma = 0
para cada símbolo, de derecha a izquierda:
    a = factor × valor(símbolo)
    factor = (factor == 2) ? 1 : 2
    suma += piso(a / 32) + (a mod 32)
control = alfabeto[(32 − (suma mod 32)) mod 32]
```

No protege de nadie: detecta el error de tecleo antes de gastar un intento. Detecta toda
sustitución de un símbolo y casi todas las transposiciones de dos símbolos vecinos, no todas.

## Normalizar lo tecleado

Solo se acepta ASCII. Lo tecleado puede traer letras (`A`–`Z`, `a`–`z`), dígitos (`0`–`9`), el
guion (`-`) y espacio en blanco: espacio, tabulador, salto de línea y retorno de carro. Con
cualquier otro carácter el código está mal formado, y eso se comprueba **antes** de normalizar:
una letra acentuada o de otro alfabeto, un dígito de ancho completo, un guion largo o un espacio
de no separación no se convierten en nada.

El orden importa. Pasar a mayúsculas convierte letras que no son ASCII en letras que sí lo son
(`ß` → `SS`, `ı` → `I`, `ſ` → `S`), y lo que muchos lenguajes llaman «espacio» incluye caracteres
que una persona no ve (U+00A0, U+FEFF, U+2028). Normalizando primero, lo tecleado con ellos
acabaría siendo un código válido.

Después:

1. Pasar a mayúsculas.
2. Quitar guiones y espacio en blanco.
3. `I` y `L` pasan a `1`; `O` pasa a `0`.

Lo que queda tiene que ser exactamente veinte símbolos del alfabeto con su símbolo de control
correcto. Si no, el código está mal formado: el relayer responde `400 INVITE_MALFORMED` sin
consultar la base, y ese intento no cuenta como rechazo. El relayer no acepta más de 64 caracteres
tecleados.

## Hash

Lo que se guarda y se busca, en el relayer y en la emisión:

```
SHA-256("raiz-invite-v1\0" || código normalizado, en ASCII)
```

Son los 14 caracteres de `raiz-invite-v1`, un byte cero y los 20 del código: 35 bytes. El prefijo
ata el hash a este formato.

## Vectores

[`docs/vectors/raiz-invite-v1.json`](vectors/raiz-invite-v1.json) trae cinco códigos con
los bytes de azar de los que salen, su forma normalizada y su hash, y tres maneras de teclear uno
de ellos que deben dar lo mismo. Los tests del relayer los leen de ese archivo
(`test/invites/code.test.ts`), y son los que tiene que cumplir la app.

| Azar (hex) | Código | SHA-256 |
|---|---|---|
| `000000000000000000000000` | `00000-00000-00000-00000` | `de9cf88cce263f99a5d5b5eaf85dc09dc3531ce293b2efce3be077d10f91f576` |
| `ffffffffffffffffffffffff` | `ZZZZZ-ZZZZZ-ZZZZZ-ZZZZK` | `acbc5be609cc2604ba4023dbc5a4b8cb6f84be4c70745525382bae749f124782` |
| `0123456789abcdef01234567` | `04HMA-SW9NF-6YY09-38NKM` | `209fcfc30859fb2b9fb3d7b153151e0095b1d37e1fe94ab3774a8bb4a4a91758` |
| `deadbeefcafebabe00112233` | `VTPVX-VYAZT-XBW00-H48SY` | `3843fb5434315e8d9b6d67ee8435ef67ed2c48a9cc1797af7f7ff07f6cb1c42f` |
| `8f1c2a7b9d3e4f5061728394` | `HWE2M-YWX7S-7N0RB-JGEAS` | `8d43d81b8762e70764f0217e9ac96b3013c871a5cf2bd8311266f666c34072c1` |

| Tecleado | Normalizado |
|---|---|
| `04hma-sw9nf-6yy09-38nkm` | `04HMASW9NF6YY0938NKM` |
| `o4hmasw9nf6yyo938nkm` | `04HMASW9NF6YY0938NKM` |
| ` 04HMA SW9NF 6YY09 38NKM ` | `04HMASW9NF6YY0938NKM` |

## Lo que el formato no hace

- **No identifica a nadie.** El código no lleva dentro ni el territorio ni a quién se le dio: eso
  está en la base del relayer, ligado al hash.
- **No caduca por sí mismo.** El vencimiento es de la invitación, no del código.
- **No distingue versiones.** Un formato nuevo tendría otro prefijo en el hash y, si hiciera
  falta, otra longitud.
