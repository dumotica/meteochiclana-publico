#!/bin/bash
# Copia pública de MeteoChiclana (11-dic-2026).
# El repositorio privado (origin) guarda TODO con su historial. Este script hace una foto del último commit del
# privado SIN lo que lista .publico-excluir y la sube como UN commit nuevo al repositorio público (remoto «publico»).
# El público nunca recibe el historial del privado: cada exportación es un commit encima del anterior público.
# Uso: tools/exportar_publico.sh [--ver]   (--ver: prepara la copia y enseña qué subiría, sin subir)
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=$(pwd)
DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT

URL=$(git remote get-url publico)
git clone -q "$URL" "$DIR/pub" 2>/dev/null || { mkdir -p "$DIR/pub"; git -C "$DIR/pub" init -q -b main; git -C "$DIR/pub" remote add origin "$URL"; }

# Foto del último commit del privado (solo lo versionado: nada de .env, datos ni copias)
find "$DIR/pub" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
git archive HEAD | tar -x -C "$DIR/pub"
grep -vE '^\s*(#|$)' .publico-excluir | while read -r p; do rm -rf "$DIR/pub/${p%/}"; done

# Comprobación: nada de la instalación ni secretos del .env en la copia
FALLO=0
# IPs de la red de casa y rutas del servidor (los usuarios y claves los mira el bucle de abajo con los valores del .env)
if grep -rnE '192\.168\.[0-9]+\.[0-9]+|/ro[o]t/' "$DIR/pub" --exclude-dir=.git --exclude=package-lock.json --exclude=exportar_publico.sh; then FALLO=1; fi
while IFS='=' read -r k v; do
  v=${v//\"/}
  [[ "$k" =~ (KEY|TOKEN|PASS|SECRET|USER) && ${#v} -ge 6 ]] || continue
  if grep -rqF --exclude-dir=.git -- "$v" "$DIR/pub"; then echo "SECRETO del .env en la copia: $k"; FALLO=1; fi
done < <(grep -E '^[A-Z_]+=' .env)
[ $FALLO = 0 ] || { echo "NO se sube: hay datos internos en la copia (arriba)."; exit 1; }

cd "$DIR/pub"
git add -A
if git diff --cached --quiet; then echo "Sin cambios desde la última exportación."; exit 0; fi
git -c user.name="$(git -C "$REPO" config user.name)" -c user.email="$(git -C "$REPO" config user.email)" \
  commit -q -m "MeteoChiclana $(date +%Y-%m-%d) (desde el privado $(git -C "$REPO" rev-parse --short HEAD))"
git show --stat --format='%s' HEAD | tail -n +1 | head -80
if [ "${1:-}" = "--ver" ]; then echo "(--ver: no se sube)"; exit 0; fi
git push -q origin HEAD:main
echo "Subido a $URL"
