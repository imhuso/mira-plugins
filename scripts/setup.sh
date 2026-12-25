#!/bin/bash
# Link the Mira source tree (contract packages live there) and install dev dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
MIRA_DIR=${MIRA_DIR:-../mira}
[ -d "$MIRA_DIR/packages/kernel" ] || { echo "Mira source not found: $MIRA_DIR (set MIRA_DIR)" >&2; exit 1; }
ln -sfn "$(cd "$MIRA_DIR" && pwd)" .mira
bun install
