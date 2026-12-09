#!/usr/bin/env bash
# Comprueba el tag de una versión antes de publicarla, o después, por quien la
# recibe. No usa GitHub: solo git y ssh-keygen.
#
#   bash scripts/verify-tag.sh v0.4.0              # contra origin/main
#   bash scripts/verify-tag.sh v0.4.0 main         # contra otra rama principal
#
# La rama principal se da por su nombre y nunca es un tag: con barra es la de un
# remoto (origin/main es refs/remotes/origin/main) y sin barra, una rama local
# (main es refs/heads/main). También vale el nombre completo: refs/heads/… o
# refs/remotes/….
#
# Tiene que cumplirse todo:
#   1. El tag tiene la forma vX.Y.Z, o vX.Y.Z-rc.N para un ensayo.
#   2. Es un tag anotado (un tag ligero no puede llevar firma).
#   3. Lo firma una llave SSH de `allowed_signers`, y esa es su única firma: una
#      firma OpenPGP o X.509 no vale, tenga el llavero que tenga quien comprueba.
#      El archivo se lee de la rama principal, no del tag: un tag no puede traer
#      consigo la llave que lo da por bueno.
#   4. Lo firmado es ese tag: el objeto firmado lleva ese mismo nombre y apunta a
#      un commit. La firma de un ensayo no vale para la versión final.
#   5. X.Y.Z es la versión de package.json en el commit del tag.
#   6. El commit del tag está en la rama principal.
#
# Sale con 0 si todo se cumple y con 1 en cuanto algo no. En GitHub Actions deja
# en las salidas del paso: tag (sin la v), version, commit y prerelease.
set -euo pipefail
# Lo que se compara aquí son bytes: el veredicto no depende del idioma de quien comprueba.
export LC_ALL=C

tag="${1:-}"
main="${2:-origin/main}"
if [ -z "$tag" ]; then
  echo "Uso: bash scripts/verify-tag.sh <tag> [rama principal, por defecto origin/main]" >&2
  exit 2
fi

fail() {
  echo "verify-tag: $1" >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::error::$1"; fi
  exit 1
}

# Lee la versión de un package.json sin un lector de JSON (aquí solo hay git y
# ssh-keygen): da por buena solo la forma en que lo escribe npm y, ante cualquier
# otra, no dice nada y sale con 1.
#   - La primera línea es «{».
#   - "version" está una sola vez en todo el archivo, y el archivo no lleva
#     ningún \u, ni siquiera dentro de un texto: con un escape, otra clave se
#     llamaría igual sin parecerlo, y distinguir un escape de una barra escapada
#     seguida de una u pide un lector de JSON.
#   - Está en su propia línea de primer nivel: dos espacios, la clave y su valor.
#   - Antes de ella solo hay claves de primer nivel con un valor simple: ningún
#     objeto ni lista que pudiera seguir abierto.
package_version() {
  local text="$1" rest line first=1
  local simple='^  "[^"\\]+": ("([^"\\]|\\.)*"|-?[0-9][0-9.eE+-]*|true|false|null),$'
  local wanted='^  "version": "([0-9A-Za-z.+-]+)",?$'
  rest="${text#*\"version\"}"
  if [ "$rest" = "$text" ]; then return 1; fi
  case "$rest" in *'"version"'*) return 1 ;; esac
  case "$text" in *'\u'*) return 1 ;; esac
  while IFS= read -r line; do
    if [ "$first" = 1 ]; then
      first=0
      if [ "$line" != "{" ]; then return 1; fi
    elif [[ "$line" =~ $wanted ]]; then
      printf '%s' "${BASH_REMATCH[1]}"
      return 0
    elif ! [[ "$line" =~ $simple ]]; then
      return 1
    fi
  done <<< "$text"
  return 1
}

form='^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'
if ! [[ "$tag" =~ $form ]]; then
  fail "el tag $tag no tiene la forma vX.Y.Z ni vX.Y.Z-rc.N"
fi

# Cada nombre se resuelve UNA vez, por su referencia completa, y de ahí en
# adelante se trabaja con el objeto y no con el nombre. Para git un nombre corto
# es antes un tag que una rama: un tag llamado `main` u `origin/main` se haría
# pasar por la rama principal, y de él saldrían la lista de llaves y el «está en
# la rama principal».
if ! tag_object="$(git show-ref --verify --hash "refs/tags/$tag" 2> /dev/null)"; then
  fail "no existe el tag $tag en este repositorio (¿falta git fetch --tags?)"
fi

case "$main" in
  refs/heads/* | refs/remotes/*) main_ref="$main" ;;
  refs/*) fail "la rama principal tiene que ser una rama (refs/heads/… o refs/remotes/…), y $main no lo es" ;;
  */*) main_ref="refs/remotes/$main" ;;
  *) main_ref="refs/heads/$main" ;;
esac
if ! main_commit="$(git show-ref --verify --hash "$main_ref" 2> /dev/null)" ||
  ! main_commit="$(git rev-parse --quiet --verify "$main_commit^{commit}" 2> /dev/null)"; then
  fail "no existe la rama principal $main ($main_ref) en este repositorio"
fi

# El objeto del tag se lee una vez: de él salen la firma y lo que la firma cubre.
if ! object="$(git cat-file tag "$tag_object" 2> /dev/null)"; then
  fail "el tag $tag es ligero: no lleva firma. Hay que crearlo con git tag -s"
fi

# Los archivos se leen tal cual los guarda git (cat-file), sin filtros ni conversiones.
signers="$(mktemp)"
trap 'rm -f "$signers"' EXIT
if ! git cat-file blob "$main_commit:allowed_signers" > "$signers" 2> /dev/null; then
  fail "no hay archivo allowed_signers en $main: sin él no se puede decir quién firma las versiones"
fi

# Solo vale una firma, y SSH. git elige con qué programa comprueba una firma por
# cómo empieza, y una firma OpenPGP la da por buena el llavero de quien comprueba,
# sin mirar `allowed_signers`: aquí no llega a comprobarse.
unsigned="el tag $tag no lleva una firma válida de una llave de allowed_signers ($main)"
# Los bytes tal cual, para que el mismo tag dé el mismo veredicto en Windows y
# en Linux: con -U, el grep de Git Bash no quita el CR del final de cada línea;
# y con el punto del final, la sustitución no se lleva el CR junto con el último
# salto de línea (Git Bash quita "\r\n" ahí, y Linux solo "\n").
armor="$(printf '%s\n' "$object" | grep -aU '^-----BEGIN ' || true; printf .)"
armor="${armor%.}"
armor="${armor%$'\n'}"
case "$armor" in
  "-----BEGIN SSH SIGNATURE-----") ;;
  "") fail "$unsigned: no lleva firma" ;;
  *$'\r'*) fail "$unsigned: su firma lleva fines de línea CRLF, y git los escribe con LF" ;;
  *) fail "$unsigned: solo vale una firma SSH, y lleva otra o más de una" ;;
esac

if ! verified="$(git -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$tag_object" 2>&1)"; then
  printf '%s\n' "$verified" >&2
  fail "$unsigned"
fi
# Lo que dice ssh-keygen al dar por buena la firma: quién firmó y con qué llave.
good='^Good "git" signature for [^ ]+ with [^ ]+ key [^ ]+$'
signature=""
while IFS= read -r line; do
  if [[ "$line" =~ $good ]]; then
    signature="$line"
    break
  fi
done <<< "$verified"
if [ -z "$signature" ]; then
  printf '%s\n' "$verified" >&2
  fail "$unsigned: git no la comprobó como una firma SSH"
fi

# Lo firmado es este tag y no otro. El objeto dice en sus tres primeras líneas a
# qué apunta y cómo se llama, y la firma las cubre; el nombre del que cuelga no lo
# cubre nadie: `git tag v0.4.0 v0.4.0-rc.1` no firma nada, cuelga de otro nombre
# el mismo objeto.
points_to="${object%%$'\n'*}"
rest="${object#*$'\n'}"
kind="${rest%%$'\n'*}"
rest="${rest#*$'\n'}"
named="${rest%%$'\n'*}"
if [ "$named" != "tag $tag" ]; then
  signed="otro nombre"
  if [ "$named" != "${named#tag }" ] && [[ "${named#tag }" =~ $form ]]; then signed="el $named"; fi
  fail "el tag $tag no es lo que se firmó: el objeto firmado es $signed, y el nombre es parte de lo firmado"
fi
commit="$(git rev-parse --quiet --verify "$tag_object^{commit}" 2> /dev/null || true)"
if [ "$kind" != "type commit" ] || [ -z "$commit" ] || [ "$points_to" != "object $commit" ]; then
  fail "el tag $tag no apunta a un commit: lo firmado tiene que ser el commit de la versión, no otro tag ni un archivo"
fi

if ! manifest="$(git cat-file blob "$commit:package.json" 2> /dev/null)"; then
  fail "no hay package.json en el commit del tag $tag"
fi
if ! version="$(package_version "$manifest")"; then
  fail "no se puede leer sin ambigüedad la versión de package.json en el commit del tag $tag: tiene que estar como lo escribe npm, con \"version\" una sola vez en el archivo, en su línea de primer nivel y antes de cualquier objeto o lista, y sin ningún \\u en todo el archivo"
fi
number="${tag#v}"
if [ -z "$version" ] || [ "${number%%-rc.*}" != "$version" ]; then
  fail "el tag $tag no corresponde a la versión ${version:-desconocida} de package.json en su commit"
fi

if ! git merge-base --is-ancestor "$commit" "$main_commit"; then
  fail "el commit del tag $tag ($commit) no está en $main"
fi

prerelease=false
case "$number" in *-rc.*) prerelease=true ;; esac

echo "tag:      $tag"
echo "versión:  $version"
echo "commit:   $commit (está en $main)"
echo "firma:    $signature"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "tag=$number"
    echo "version=$version"
    echo "commit=$commit"
    echo "prerelease=$prerelease"
  } >> "$GITHUB_OUTPUT"
fi
