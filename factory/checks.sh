#!/usr/bin/env bash
# Deterministic quality gate. The factory runs this before any reviewer and again
# on the merge result. Put your project's real lint / typecheck / test / build here.
# Exit 0 = PASS, anything else = FAIL.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "== lint (syntax check)"
npm run --silent lint

echo "== formal (Quint, only when a modelled flow changed)"
bash factory/formal.sh

echo "== tests"
npm test --silent

echo "CHECKS OK"
