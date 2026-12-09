#!/usr/bin/env bash
# Comprueba el tag de una versión antes de publicarla, o después, por quien la
# recibe. No usa GitHub: solo git y ssh-keygen.
#
#   bash scripts/verify-tag.sh v0.4.0              # contra origin/main
#   bash scripts/verify-tag.sh v0.4.0 main         # contra otra rama principal
#
# Tiene que cumplirse todo:
#   1. El tag tiene la forma vX.Y.Z, o vX.Y.Z-rc.N para un ensayo.
#   2. Es un tag anotado (un tag ligero no puede llevar firma).
#   3. X.Y.Z es la versión de package.json en el commit del tag.
#   4. Lo firma una llave SSH de `allowed_signers`. El archivo se lee de la rama
#      principal, no del tag: un tag no puede traer consigo la llave que lo da
#      por bueno.
#   5. El commit del tag está en la rama principal.
#
# Sale con 0 si todo se cumple y con 1 en cuanto algo no. En GitHub Actions deja
# en las salidas del paso: tag (sin la v), version, commit y prerelease.
set -euo pipefail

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

if ! printf '%s' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'; then
  fail "el tag $tag no tiene la forma vX.Y.Z ni vX.Y.Z-rc.N"
fi

if ! git rev-parse --quiet --verify "refs/tags/$tag" > /dev/null; then
  fail "no existe el tag $tag en este repositorio (¿falta git fetch --tags?)"
fi
if ! git rev-parse --quiet --verify "$main^{commit}" > /dev/null; then
  fail "no existe la rama principal $main en este repositorio"
fi

if [ "$(git cat-file -t "refs/tags/$tag")" != "tag" ]; then
  fail "el tag $tag es ligero: no lleva firma. Hay que crearlo con git tag -s"
fi

commit="$(git rev-parse "refs/tags/$tag^{commit}")"

version="$(git show "$commit:package.json" | sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*$/\1/p' | head -n 1)"
number="${tag#v}"
if [ -z "$version" ] || [ "${number%%-rc.*}" != "$version" ]; then
  fail "el tag $tag no corresponde a la versión ${version:-desconocida} de package.json en su commit"
fi

signers="$(mktemp)"
trap 'rm -f "$signers"' EXIT
if ! git show "$main:allowed_signers" > "$signers" 2> /dev/null; then
  fail "no hay archivo allowed_signers en $main: sin él no se puede decir quién firma las versiones"
fi

if ! signature="$(git -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$tag" 2>&1)"; then
  printf '%s\n' "$signature" >&2
  fail "el tag $tag no lleva una firma válida de una llave de allowed_signers ($main)"
fi

if ! git merge-base --is-ancestor "$commit" "$main"; then
  fail "el commit del tag $tag ($commit) no está en $main"
fi

prerelease=false
case "$number" in *-rc.*) prerelease=true ;; esac

echo "tag:      $tag"
echo "versión:  $version"
echo "commit:   $commit (está en $main)"
echo "firma:    $(printf '%s\n' "$signature" | grep -i 'good' | head -n 1)"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "tag=$number"
    echo "version=$version"
    echo "commit=$commit"
    echo "prerelease=$prerelease"
  } >> "$GITHUB_OUTPUT"
fi
