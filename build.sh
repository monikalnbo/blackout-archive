#!/bin/sh
# Compiles the game to WebAssembly. Needs LLD and the Blood version pinned
# in package.blood (https://blood-lang.org). docs/blackout.wasm is checked
# in so GitHub Pages can serve the game without a build step.
set -e
cd "$(dirname "$0")"
WANT="$(sed -n 's/^ *toolchain: *"\([^"]*\)".*/\1/p' package.blood)"
BLOOD="${BLOOD:-$(command -v blood || echo "$HOME/.blood/bin/blood")}"
GOT="$("$BLOOD" --version | sed -n 's/^blood \([0-9][0-9.]*\).*/\1/p')"
[ "$GOT" = "$WANT" ] || { echo "Needs Blood $WANT, but $BLOOD is ${GOT:-unknown}" >&2; exit 1; }
"$BLOOD" build . --target wasm32-unknown-unknown --emit cdylib -o docs/blackout.wasm
ls -l docs/blackout.wasm
