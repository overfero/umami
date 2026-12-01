#!/bin/sh
# Stage and qualify the Docker-free platform-managed worker. Run as the app user.
set -eu
umask 077

if [ "$#" -ne 1 ] && { [ "$#" -ne 5 ] || [ "$2" != '--offline' ]; }; then
  echo 'Usage: sh scripts/ai/verifier/setup-native.sh /absolute/private/work-directory [--offline /browser-cache /library-dir /font-dir]' >&2
  exit 2
fi

work=$1
case "$work" in
  /*) ;;
  *) echo 'Use an absolute work directory outside the checkout.' >&2; exit 2 ;;
esac

cd "$(dirname "$0")/../../.."
checkout=$(pwd -P)
if [ ! -d "$work" ] || [ "$(realpath -- "$work")" != "$work" ]; then
  echo 'Create the private work directory first and use its canonical absolute path.' >&2
  exit 2
fi
case "$work/" in
  "$checkout/"*) echo 'Use a work directory outside the checkout.' >&2; exit 2 ;;
  */umami-run/*) echo 'Keep verifier binaries outside umami-run; use a separate private directory.' >&2; exit 2 ;;
esac
if [ -e "$work/runtime" ] || [ -L "$work/runtime" ]; then
  echo 'Runtime already exists; use a new work directory for each release.' >&2
  exit 2
fi

# Fail before downloads if the sandbox blocks a required syscall or the user is root.
node scripts/ai/verifier/landlock-preflight.mjs --native-managed
if [ "$#" -eq 5 ]; then
  # The operator pre-provisions the locked playwright-core and browser bundle.
  # Offline mode never installs packages or downloads browser revisions.
  node scripts/ai/verifier/stage-bubblewrap.mjs "$work/runtime" "$3" native-managed "$4" "$5"
else
  npm ci --prefix deploy/analyst-verifier --ignore-scripts --no-audit --no-fund
  export PLAYWRIGHT_BROWSERS_PATH="$work/browsers"
  node deploy/analyst-verifier/node_modules/playwright-core/cli.js install --only-shell chromium
  node scripts/ai/verifier/stage-bubblewrap.mjs "$work/runtime" "$PLAYWRIGHT_BROWSERS_PATH" native-managed
fi
node scripts/ai/verifier/landlock-proof.mjs "$work/runtime" --native-managed
printf '\nNative worker proof passed. Configure the server with:\nAI_ANALYST_VERIFIER_LAUNCHER=native-managed\nAI_ANALYST_VERIFIER_RUNTIME=%s/runtime\n' "$work"
