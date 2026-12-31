#!/usr/bin/env bash
set -euo pipefail

# Only the dedicated test URLs may override disposable services.
if [[ -z ${REDIS_TEST_URL:-} && -z ${POSTGRES_TEST_URL:-} ]]; then
  command -v docker >/dev/null || {
    echo 'Install Docker or set REDIS_TEST_URL and POSTGRES_TEST_URL for disposable databases.' >&2
    exit 1
  }
  containers=()
  cleanup() {
    if (( ${#containers[@]} )); then
      docker rm -fv "${containers[@]}" >/dev/null
    fi
  }
  trap cleanup EXIT
  redis=$(docker run -d --rm -p 127.0.0.1::6379 redis:7-alpine)
  containers+=("$redis")
  postgres=$(docker run -d --rm -p 127.0.0.1::5432 \
    -e POSTGRES_DB=chat_test -e POSTGRES_PASSWORD=postgres postgres:16-alpine)
  containers+=("$postgres")
  for attempt in {1..60}; do
    if docker exec "$redis" redis-cli ping >/dev/null &&
      docker exec "$postgres" pg_isready -q -h 127.0.0.1 -U postgres -d chat_test; then
      break
    fi
    if (( attempt == 60 )); then
      echo 'Test databases did not become ready within 60 attempts.' >&2
      exit 1
    fi
    sleep 1
  done
  REDIS_TEST_URL="redis://$(docker port "$redis" 6379/tcp)"
  POSTGRES_TEST_URL="postgres://postgres:postgres@$(docker port "$postgres" 5432/tcp)/chat_test"
  export REDIS_TEST_URL POSTGRES_TEST_URL
elif [[ -z ${REDIS_TEST_URL:-} || -z ${POSTGRES_TEST_URL:-} ]]; then
  echo 'Provide both REDIS_TEST_URL and POSTGRES_TEST_URL, or neither to use Docker.' >&2
  exit 1
fi

# Keep disposable database URLs out of the build cache key.
(
  unset REDIS_TEST_URL POSTGRES_TEST_URL
  pnpm turbo run build --filter=create-chat-sdk --filter=@chat-adapter/slack --filter='@chat-adapter/state-*'
)
# Never restore test outcomes from Turbo's cache.
pnpm --filter @chat-adapter/integration-tests exec vitest run --config vitest.e2e.config.ts "$@"
