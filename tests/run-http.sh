#!/bin/sh
# Each suite owns its service, mock and credentials. Run sequentially so
# failures map to one process and a suite can never inherit a live config.
set -eu
cd "$(dirname "$0")/.."
for suite in tests/*.mjs; do
    printf '\n%s\n' "$suite"
    node "$suite"
done
