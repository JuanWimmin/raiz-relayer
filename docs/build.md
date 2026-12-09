# Comprobar y reconstruir una versión de raiz-relayer

> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**

Qué puede comprobar quien recibe una versión, sin fiarse de quien la publica, y cómo reconstruirla
desde su tag. Los ejemplos usan `v0.4.0`.

**No se afirma reproducibilidad bit a bit de la imagen.** Reconstruirla desde el mismo commit da
una imagen con otro digest. Lo que sí se puede comprobar es de qué commit y de qué workflow salió
la imagen publicada, y eso es lo que hace este documento.

Una versión son cuatro cosas, y cada una se comprueba por separado:

| Qué | Dónde está | Cómo se comprueba |
|---|---|---|
| El tag `v0.4.0`, firmado | En el repositorio | [El tag](#1-el-tag) |
| La imagen, identificada por su digest | En GHCR, `ghcr.io/juanwimmin/raiz-relayer` | [La imagen](#2-la-imagen) |
| La atestación de procedencia de esa imagen | En GHCR, junto a la imagen, y en GitHub | [La imagen](#2-la-imagen) |
| El Release, con sus adjuntos | En la página de Releases del repositorio | [Los adjuntos](#3-los-adjuntos-del-release) |

Hace falta `git` 2.34 o posterior con `ssh-keygen`, la [CLI de GitHub](https://cli.github.com/)
(`gh`) y, para la imagen, Docker.

## 1. El tag

```bash
git clone https://github.com/JuanWimmin/raiz-relayer && cd raiz-relayer
git fetch origin "+refs/heads/main:refs/remotes/origin/main" "+refs/tags/v0.4.0:refs/tags/v0.4.0"
bash scripts/verify-tag.sh v0.4.0
```

El script se corre desde la copia de la rama principal, como queda al clonar: no después de hacer
`git checkout` del tag, porque entonces correría la copia que trae el tag, y esa la escribe quien
lo crea. Los nombres van completos (`refs/heads/…`, `refs/tags/…`): para git un nombre corto es antes
un tag que una rama, y un tag llamado `main` u `origin/main` se haría pasar por la rama principal.
El script hace lo mismo por dentro: la rama principal la toma por su nombre completo (`origin/main`
es `refs/remotes/origin/main`; `main`, `refs/heads/main`), nunca de un tag, y de ahí en adelante
trabaja con el commit al que apunta.

Sale con 0 solo si se cumple todo esto, y con 1 en cuanto algo no:

1. El tag tiene la forma `vX.Y.Z`, o `vX.Y.Z-rc.N` si es un ensayo.
2. Es un tag anotado: uno ligero no puede llevar firma.
3. Lo firma una llave SSH de [`allowed_signers`](../allowed_signers), y esa es su única firma: una
   firma OpenPGP no vale, tenga quien comprueba la llave que tenga en su llavero. La firma va con
   las líneas como las escribe git, con LF: con CRLF no vale, aunque `ssh-keygen` la aceptaría. Ese
   archivo se lee de la rama principal, no del tag: un tag no puede traer consigo la llave que lo da
   por bueno.
4. Lo firmado es ese tag: el objeto firmado lleva ese mismo nombre y apunta a un commit. La firma
   de un ensayo colgada del nombre de la versión (`git tag v0.4.0 v0.4.0-rc.1`) no vale.
5. `X.Y.Z` es la versión de `package.json` en el commit del tag. El script la lee sin un lector de
   JSON, así que tiene que estar como la escribe npm: `"version"` una sola vez en el archivo, en su
   línea de primer nivel y antes de cualquier objeto o lista. Además, el archivo no puede llevar
   ningún `\u`, ni siquiera dentro de un texto (`"C:\\users"` también cuenta): distinguir un escape
   de una barra escapada pediría un lector de JSON. Si no, no la da por leída.
6. El commit del tag está en la rama principal.

A mano, lo esencial son dos líneas:

```bash
git show refs/remotes/origin/main:allowed_signers > allowed_signers.main
git -c gpg.ssh.allowedSignersFile=allowed_signers.main verify-tag refs/tags/v0.4.0
```

Valen si lo que dice es `Good "git" signature for <quién> with … key …`, que es ssh-keygen con la
lista de la rama principal; si habla `gpg`, la firma es OpenPGP y la dio por buena el llavero de
quien comprueba. Y la línea `tag` de `git cat-file tag refs/tags/v0.4.0` tiene que decir `v0.4.0`.

**Qué prueba y qué no.** Prueba que quien tiene la clave secreta de una llave de
`allowed_signers` firmó ese tag sobre ese commit. No prueba quién controla el repositorio: la
lista se lee de `main`, y quien pueda escribir en `main` puede cambiarla. Quien quiera no depender
de eso anota la llave la primera vez y comprueba que sigue siendo la misma.

El repositorio publica sus versiones con los **releases inmutables** de GitHub: una vez publicado
un Release, su tag no se puede mover ni borrar mientras exista, sus adjuntos no se pueden cambiar
y el nombre del tag no se puede reutilizar. Se ve en la página del Release («Immutable») y se
comprueba con:

```bash
gh release verify v0.4.0 --repo JuanWimmin/raiz-relayer
```

## 2. La imagen

El digest de la imagen está en el Release, en `image-digest.txt`:

```bash
gh release download v0.4.0 --repo JuanWimmin/raiz-relayer --dir release-v0.4.0
IMAGE="$(cat release-v0.4.0/image-digest.txt)"     # ghcr.io/juanwimmin/raiz-relayer@sha256:…

gh attestation verify "oci://$IMAGE" \
  --repo JuanWimmin/raiz-relayer \
  --signer-workflow JuanWimmin/raiz-relayer/.github/workflows/release.yml \
  --source-ref refs/tags/v0.4.0 \
  --source-digest "$(git rev-parse 'refs/tags/v0.4.0^{commit}')"
```

Si pasa, esa imagen —ese digest exacto— la construyó el workflow
[`release`](../.github/workflows/release.yml) de este repositorio, en GitHub Actions, a partir del
tag `v0.4.0` y de ese commit. La firma es de Sigstore, con un certificado de corta vida emitido
para esa ejecución del workflow: no hay una llave del proyecto que se pueda filtrar.

- Si el paquete de GHCR es privado, antes hay que entrar: `docker login ghcr.io`.
- La imagen se pide siempre por su digest. No se publica ningún tag `latest`, y un tag de versión
  en un registro se puede volver a apuntar; un digest, no.

Lo que la imagen dice de sí misma, y lo que BuildKit dejó junto a ella en el registro:

```bash
docker pull "$IMAGE"
docker image inspect "$IMAGE" --format '{{ json .Config.Labels }}' | jq .
#   org.opencontainers.image.revision: el commit · .version · .source · .licenses
docker buildx imagetools inspect "$IMAGE" --format '{{ json .SBOM.SPDX }}'        # el SBOM
docker buildx imagetools inspect "$IMAGE" --format '{{ json .Provenance.SLSA }}'  # la procedencia de BuildKit
```

Las etiquetas y esos dos documentos los escribe la propia construcción: informan, pero lo que está
firmado y se verifica es la atestación de arriba.

## 3. Los adjuntos del Release

```bash
cd release-v0.4.0
sha256sum -c SHA256SUMS
```

| Archivo | Qué es | Qué mirar |
|---|---|---|
| `claims-report.json` | Cada afirmación del [modelo de amenazas](threat-model.md) con los tests que la respaldan | `ok` es `true`; `commit` es el del tag; `sources.junit.sha256` es el SHA-256 de `junit.xml`, y `sources.claims.sha256`, el de `docs/threat-model.claims.json` en el tag |
| `junit.xml` | El reporte de tests del que sale ese informe | Ningún test falla ni está saltado: en la pasada de una versión no se salta ninguno |
| `sbom.spdx.json` | El SBOM de la imagen, el mismo que está en el registro | |
| `image-digest.txt` | La imagen, con su digest | Es la que se verificó en el paso 2, y es de `ghcr.io/juanwimmin/raiz-relayer` |
| `compose.yaml` | El despliegue de referencia de esa versión | Es el del tag |
| `e1-redeem.json` | Un canje real en testnet hecho con esa imagen | `digest` es el de la imagen; `expert` lleva a la transacción en Stellar Expert, donde se ve la llamada a `Governance.mint_resident` |
| `SHA256SUMS` | Los SHA-256 de los demás | |

```bash
jq '{ok, commit, version, totals}' claims-report.json
jq -r '.sources.junit.sha256' claims-report.json && sha256sum junit.xml
jq -r '.sources.claims.sha256' claims-report.json && git cat-file blob 'refs/tags/v0.4.0:docs/threat-model.claims.json' | sha256sum
jq '{ok, digest, digestFromRegistry, txHash, expert}' e1-redeem.json
```

`SHA256SUMS` lo escribe el mismo workflow que sube los adjuntos: detecta un archivo cambiado por
error o una descarga a medias, no a alguien que controle el Release. Lo que impide cambiar un
adjunto después de publicado es que el Release sea inmutable;
`gh release verify-asset v0.4.0 <archivo> --repo JuanWimmin/raiz-relayer` comprueba que un archivo
descargado es el que se publicó.

El workflow no crea el Release si los adjuntos no hablan de lo mismo: el informe tiene que estar en
verde y ser de ese commit, de ese JUnit y del modelo de amenazas del tag; en el JUnit no puede
fallar ningún test ni haber ninguno saltado; la imagen tiene que ser la de este repositorio, y el
canje, haberse hecho con ella ([`scripts/release-assets.mjs`](../scripts/release-assets.mjs)).

## 4. Reconstruir desde el tag

Después de comprobar el tag (paso 1, con la copia de la rama principal):

```bash
git checkout --detach refs/tags/v0.4.0

# El código y sus tests, con la versión de Node de .nvmrc
npm ci
npm run typecheck && npm run build
npm run test:ci && npm run claims      # los tests y el informe de afirmaciones, en reports/

# La imagen
docker build -t raiz-relayer:reconstruida \
  --build-arg SOURCE=https://github.com/JuanWimmin/raiz-relayer \
  --build-arg REVISION="$(git rev-parse HEAD)" \
  --build-arg VERSION=0.4.0 .
```

La imagen base va fijada por su digest en el `Dockerfile` y las dependencias, por el
`package-lock.json`, que `npm ci` respeta y comprueba. Aun así **el digest de la imagen
reconstruida no coincide con el publicado**, y no se ha medido cuánto se parecen por dentro: las
fechas de las capas y los documentos que BuildKit adjunta cambian en cada construcción. Por eso no
se afirma reproducibilidad, y por eso lo que une la imagen publicada con su código es la
atestación.

Una imagen reconstruida se prueba igual que la publicada: `RELAYER_IMAGE=raiz-relayer:reconstruida`
en `.env` y `docker compose up -d` ([despliegue](deployment.md)).

## Publicar una versión

Para quien mantiene el repositorio. Publicar es cosa de una persona: el workflow deja un Release
en borrador y no lo publica.

**Una vez:**

1. Crear una llave SSH solo para firmar versiones y decirle a git que firme con ella:

   ```bash
   ssh-keygen -t ed25519 -C "raiz-relayer: firma de versiones" -f ~/.ssh/raiz-relayer-firma
   git config gpg.format ssh
   git config user.signingkey ~/.ssh/raiz-relayer-firma.pub
   ```

2. Añadir su clave **pública** a [`allowed_signers`](../allowed_signers), en `main` y por un pull
   request, en una línea: `<quién> namespaces="git" ssh-ed25519 AAAA…`.
3. En GitHub: activar «Enable release immutability» (en Settings, sección «Releases»; solo vale
   para los Releases que se publiquen después) y crear el entorno `testnet` con el secreto
   `RELAYER_ADMIN_SECRET`, que es el que usa el canje real.

**En cada versión**, con `main` ya en la versión que se va a publicar (`package.json`):

```bash
git fetch origin "+refs/heads/main:refs/remotes/origin/main"
git tag -s v0.4.0-rc.1 -m "raiz-relayer 0.4.0-rc.1" refs/remotes/origin/main
bash scripts/verify-tag.sh v0.4.0-rc.1     # antes de empujarlo
git push origin refs/tags/v0.4.0-rc.1
```

El ensayo (`-rc.N`) pasa por lo mismo que la versión: tag comprobado, tests e informe, imagen en
GHCR con su atestación, canje real y Release en borrador, marcado como prelanzamiento. Si todo
sale bien se repite con `v0.4.0`, firmando un tag nuevo sobre el mismo commit
(`git tag -s v0.4.0 -m "raiz-relayer 0.4.0" 'refs/tags/v0.4.0-rc.1^{commit}'`), y se publica el
borrador desde la página de Releases. Colgar el nombre de la versión del tag del ensayo
(`git tag v0.4.0 v0.4.0-rc.1`) no firma nada: la comprobación lo rechaza, porque el objeto firmado
se llama `v0.4.0-rc.1`.

**Retirar una llave de firma** (porque se perdió, se comprometió o se cambia por otra): se borra su
línea de `allowed_signers`, en `main` y por un pull request. Ponerle `valid-before` no la retira:
git compara esa fecha con la que declara el propio tag (la del `tagger`), y esa la escribe quien
firma; con la clave secreta en la mano se firma hoy un tag fechado antes del corte, y pasa.

Los tags que firmó esa llave dejan de pasar `verify-tag.sh` en cuanto su línea sale de `main`,
porque la lista se lee siempre de la rama principal de hoy. Si la llave se comprometió, es lo que
se quiere: no hay forma de distinguir uno de sus tags viejos de uno nuevo fechado hacia atrás. Si
solo se cambia de llave, una versión anterior se puede comprobar contra la lista de entonces, con
una rama local en el commit de `main` justo anterior al cambio (lo dice
`git log refs/remotes/origin/main -- allowed_signers`; luego `git branch lista-anterior <commit>` y
`bash scripts/verify-tag.sh v0.4.0 lista-anterior`): eso prueba que la llave estaba en la lista
entonces, no que siga siendo de fiar. Un Release publicado no se vuelve a firmar (su tag es
inmutable); la atestación de su imagen ([paso 2](#2-la-imagen)) no depende de esta llave.

- **Un Release publicado no se corrige.** Su tag queda fijo y su nombre no se puede volver a usar,
  ni borrando el Release. Si algo sale mal después de publicar, lo que sigue es otra versión. Un
  borrador sí se puede borrar y volver a generar: el workflow sustituye el borrador anterior del
  mismo tag.
- **Cada pasada emite una credencial de verdad** en el territorio de la demo, a una cuenta nueva
  que nadie usa, y la comisión la paga la cuenta de la demo.
- **El paquete de GHCR nace privado.** Mientras lo sea, solo quien tenga acceso puede traer la
  imagen y verificar su atestación. Hacerlo público no tiene vuelta atrás.
