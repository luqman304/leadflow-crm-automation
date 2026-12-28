#!/bin/sh
# Loads settings, credentials and workflows into the n8n container, then starts everything.
# Run it again after any change to .env or config/.
set -eu
cd "$(dirname "$0")/.."
trap 'rm -f build/credentials.json' EXIT
node scripts/provision.mjs "$@"
docker compose stop n8n >/dev/null 2>&1 || true
docker compose run --rm -T --entrypoint sh n8n -c 'umask 077; cat > /tmp/c.json; n8n import:credentials --input=/tmp/c.json' < build/credentials.json
docker compose run --rm -T --entrypoint sh n8n -c 'n8n import:workflow --separate --input=/build/workflows && while read -r id; do n8n publish:workflow --id="$id" </dev/null; done < /build/workflow-ids.txt'
docker compose up -d
echo "Started. Check <your n8n address>/webhook/leadflow-health"
