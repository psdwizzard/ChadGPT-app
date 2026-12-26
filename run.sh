#!/bin/zsh -f
# ChadGPT from source on macOS. Use --built for the production UI.
set -eu
cd "${0:A:h}"
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)' 2>/dev/null; then
  print -u2 'Install Node.js 24 or newer: https://nodejs.org'
  exit 1
fi
if [[ ! -f node_modules/.package-lock.json || package-lock.json -nt node_modules/.package-lock.json ]]; then
  npm ci
fi
if [[ ${1:-} == --built ]]; then
  exec npm start
fi
exec npm run dev
