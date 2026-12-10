#!/bin/sh
# Run the full `just test` (devnet end-to-end included) on a fresh copy of the
# repo in a Linux container. Yaci DevKit's npm CLI supports Linux and macOS
# only, so this is how the suite runs on Windows. From the repo root:
#   sh scripts/docker-test.sh
set -eu
ROOT="$(cd "$(dirname "$0")/.." && (pwd -W 2>/dev/null || pwd))"
IMAGE=consorcio-transparente-test
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -q -t "$IMAGE" -f "$ROOT/scripts/test.Dockerfile" "$ROOT/scripts"
fi
docker run --rm -v "$ROOT:/src:ro" "$IMAGE" bash -c '
  set -e
  rsync -a --exclude node_modules --exclude build --exclude .git --exclude "*.generated.ts" \
    --exclude plutus.json /src/ /work/
  cd /work
  # A Windows checkout may carry CRLF line endings; the scripts run under sh.
  find . -name "*.sh" -o -name Justfile -o -name "*.mjs" | xargs sed -i "s/\r$//"
  CARDANO_INIT_REQUIRE_DEVNET=1 just test
'
