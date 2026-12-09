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
git fetch origin main && git fetch origin "+refs/tags/v0.4.0:refs/tags/v0.4.0"
bash scripts/verify-tag.sh v0.4.0
```

El script sale con 0 solo si se cumple todo esto, y con 1 en cuanto algo no:

1. El tag tiene la forma `vX.Y.Z`, o `vX.Y.Z-rc.N` si es un ensayo.
2. Es un tag anotado: uno ligero no puede llevar firma.
3. `X.Y.Z` es la versión de `package.json` en el commit del tag.
4. Lo firma una llave SSH de [`allowed_signers`](../allowed_signers). Ese archivo se lee de la rama
   principal, no del tag: un tag no puede traer consigo la llave que lo da por bueno.
5. El commit del tag está en la rama principal.

A mano, lo esencial son dos líneas:

```bash
git show origin/main:allowed_signers > allowed_signers.main
git -c gpg.ssh.allowedSignersFile=allowed_signers.main verify-tag v0.4.0
```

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
  --source-digest "$(git rev-parse 'v0.4.0^{commit}')"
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
| `claims-report.json` | Cada afirmación del [modelo de amenazas](threat-model.md) con los tests que la respaldan | `ok` es `true`; `commit` es el del tag; `sources.junit.sha256` es el SHA-256 de `junit.xml` |
| `junit.xml` | El reporte de tests del que sale ese informe | Ningún test etiquetado falla ni está saltado: el informe no saldría en verde |
| `sbom.spdx.json` | El SBOM de la imagen, el mismo que está en el registro | |
| `image-digest.txt` | La imagen, con su digest | Es la que se verificó en el paso 2 |
| `compose.yaml` | El despliegue de referencia de esa versión | Es el del tag |
| `e1-redeem.json` | Un canje real en testnet hecho con esa imagen | `digest` es el de la imagen; `expert` lleva a la transacción en Stellar Expert, donde se ve la llamada a `Governance.mint_resident` |
| `SHA256SUMS` | Los SHA-256 de los demás | |

```bash
jq '{ok, commit, version, totals}' claims-report.json
jq -r '.sources.junit.sha256' claims-report.json && sha256sum junit.xml
jq '{ok, digest, digestFromRegistry, txHash, expert}' e1-redeem.json
```

`SHA256SUMS` lo escribe el mismo workflow que sube los adjuntos: detecta un archivo cambiado por
error o una descarga a medias, no a alguien que controle el Release. Lo que impide cambiar un
adjunto después de publicado es que el Release sea inmutable;
`gh release verify-asset v0.4.0 <archivo> --repo JuanWimmin/raiz-relayer` comprueba que un archivo
descargado es el que se publicó.

El workflow no crea el Release si los adjuntos no hablan de lo mismo: el informe tiene que estar en
verde y ser de ese commit y de ese JUnit, y el canje tiene que haberse hecho con esa imagen
([`scripts/release-assets.mjs`](../scripts/release-assets.mjs)).

## 4. Reconstruir desde el tag

```bash
git checkout v0.4.0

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
git fetch origin main
git tag -s v0.4.0-rc.1 -m "raiz-relayer 0.4.0-rc.1" origin/main
bash scripts/verify-tag.sh v0.4.0-rc.1     # antes de empujarlo
git push origin v0.4.0-rc.1
```

El ensayo (`-rc.N`) pasa por lo mismo que la versión: tag comprobado, tests e informe, imagen en
GHCR con su atestación, canje real y Release en borrador, marcado como prelanzamiento. Si todo
sale bien se repite con `v0.4.0` y se publica el borrador desde la página de Releases.

- **Un Release publicado no se corrige.** Su tag queda fijo y su nombre no se puede volver a usar,
  ni borrando el Release. Si algo sale mal después de publicar, lo que sigue es otra versión. Un
  borrador sí se puede borrar y volver a generar: el workflow sustituye el borrador anterior del
  mismo tag.
- **Cada pasada emite una credencial de verdad** en el territorio de la demo, a una cuenta nueva
  que nadie usa, y la comisión la paga la cuenta de la demo.
- **El paquete de GHCR nace privado.** Mientras lo sea, solo quien tenga acceso puede traer la
  imagen y verificar su atestación. Hacerlo público no tiene vuelta atrás.
