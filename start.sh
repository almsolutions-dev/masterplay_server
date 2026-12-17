#!/bin/sh
# MasterPlayServer (Linux/macOS). Requer Node.js 18 ou mais novo.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then echo "Instale o Node.js 18+ (https://nodejs.org)"; exit 1; fi
[ -f public/index.html ] || node scripts/copy-pwa.js || echo "(sem PWA: o painel em /admin funciona mesmo assim)"
exec node src/server.js
