#!/usr/bin/env bash
# Run from the repo root. Use a fresh database and leave the developer's ports alone.
set -euo pipefail
export OPENAI_API_KEY=unused ANTHROPIC_API_KEY=unused EMBEDDING_PROVIDER=openai
# Check the published address before the test removes the mapping.
docker compose config --format json | jq -e '[.services.postgres.ports[].host_ip] == ["127.0.0.1"]'
compose() {
  docker compose -p "impression-image-$$" -f docker-compose.yml -f - "$@" <<'YAML'
services:
  postgres:
    ports: !reset []
  api:
    ports: !override ["127.0.0.1::3000"]
YAML
}
trap 'compose down -v --rmi local' EXIT
compose up -d --build --wait
test "$(compose exec -T api id -un)" = node
url=http://$(compose port api 3000)
curl -fs --retry 6 --retry-all-errors --retry-delay 1 "$url/health" | grep '"ok":true'
curl -fsS "$url/start" | grep 'id="root"'
token=$(compose exec -T -w / api admin token:create me | tail -1)
curl -fsS -H "Authorization: Bearer $token" "$url/api/whoami" | grep '"name":"me"'
compose exec -T api admin db:accept-backlog --dry-run | grep 'dry run:'

# SIGTERM must stop the server, not Docker's subsequent SIGKILL (137).
id=$(compose ps -q api)
docker stop -t 3 "$id"
test "$(docker inspect -f '{{.State.ExitCode}}' "$id")" = 143
