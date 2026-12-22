#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <image> <expected-build-id>" >&2
  exit 2
fi

image="$1"
expected_build="$2"
name="llmhub-smoke-${GITHUB_RUN_ID:-local}-$$"
app="${name}-app"
db="${name}-db"
keeper="${name}-keeper"
updater="${name}-updater"
ready_attempts=90
keeper_attempts=30
base=""
app_secret="$(openssl rand -hex 32)"
database_url="postgresql://llmhub:llmhub@${db}:5432/llmhub"
runtime_probe='console.log(JSON.stringify({ bun: process.versions.bun ?? null, execPath: process.execPath, uid: process.getuid() }))'

cleanup() {
  local status=$?
  if [ "${status}" -ne 0 ]; then
    for container in "${app}" "${keeper}" "${updater}"; do
      echo "::group::${container} logs"
      docker logs "${container}" 2>&1 | tail -n 200 || true
      echo "::endgroup::"
    done
  fi
  docker rm -f -v "${app}" "${keeper}" "${updater}" "${db}" >/dev/null 2>&1 || true
  docker network rm "${name}" >/dev/null 2>&1 || true
  exit "${status}"
}
trap cleanup EXIT

expect_bun() {
  local label="$1" uid="$2" output
  shift 2
  output="$("$@")"
  if ! jq -e --argjson uid "${uid}" '.bun != null and .execPath == "/usr/local/bin/bun" and .uid == $uid' <<<"${output}" >/dev/null; then
    echo "${label} did not run on Bun as uid ${uid}: ${output}" >&2
    return 1
  fi
  echo "${label} runs Bun $(jq -r .bun <<<"${output}") as uid ${uid}"
}

expect_no_node_binary() {
  local found
  found="$(docker run --rm --user 0:0 --entrypoint sh "${image}" -c '
    command -v node
    readlink -f "$(command -v node)"
    find / -xdev \( -name node -o -name nodejs -o -name npm -o -name npx -o -name corepack -o -name yarn -o -name yarnpkg \) ! -type d \
      -exec sh -c "for path; do printf \"%s -> %s\n\" \"\$path\" \"\$(readlink -f \"\$path\")\"; done" sh {} +
  ')"
  echo "${found}"
  if [ "$(sed -n 1p <<<"${found}")" != "/usr/local/bin/node" ] || [ "$(sed -n 2p <<<"${found}")" != "/usr/local/bin/bun" ]; then
    echo "node does not resolve to /usr/local/bin/bun" >&2
    return 1
  fi
  if grep -vqE '^$| -> /usr/local/bin/bun$' <<<"$(tail -n +3 <<<"${found}")"; then
    echo "the image carries a Node.js, npm, npx, corepack, or Yarn executable" >&2
    return 1
  fi
}

wait_ready() {
  base="http://$(docker port "${app}" 3000/tcp | head -n 1)"
  for attempt in $(seq 1 "${ready_attempts}"); do
    if [ "$(docker inspect --format '{{.State.Running}}' "${app}")" != "true" ]; then
      echo "container stopped before it became ready" >&2
      return 1
    fi
    if curl -fsS --max-time 5 "${base}/internal-api/ready" >/dev/null 2>&1; then
      echo "ready after ${attempt} attempts"
      return 0
    fi
    sleep 2
  done
  echo "not ready after $((ready_attempts * 2)) seconds" >&2
  return 1
}

wait_healthy() {
  local container="$1"
  for attempt in $(seq 1 "${ready_attempts}"); do
    case "$(docker inspect --format '{{.State.Health.Status}}' "${container}")" in
      healthy)
        echo "${container} image healthcheck healthy after ${attempt} attempts"
        return 0
        ;;
      unhealthy)
        echo "${container} image healthcheck failed" >&2
        return 1
        ;;
    esac
    sleep 2
  done
  echo "${container} image healthcheck did not pass" >&2
  return 1
}

wait_keeper() {
  local logs
  for attempt in $(seq 1 "${keeper_attempts}"); do
    if [ "$(docker inspect --format '{{.State.Running}}' "${keeper}")" != "true" ]; then
      echo "keeper stopped before it became healthy" >&2
      return 1
    fi
    if docker exec "${keeper}" node keeper/keeper.mjs --healthcheck; then
      logs="$(docker logs "${keeper}" 2>&1)"
      if grep -q '"event":"keeper.step_failed"' <<<"${logs}"; then
        echo "a keeper step failed" >&2
        return 1
      fi
      if ! grep -q '"event":"keeper.started".*"journal":true' <<<"${logs}"; then
        echo "the keeper cannot write its login journal" >&2
        return 1
      fi
      echo "keeper healthy after ${attempt} attempts"
      return 0
    fi
    sleep 2
  done
  echo "keeper not healthy after $((keeper_attempts * 2)) seconds" >&2
  return 1
}

wait_updater() {
  for attempt in $(seq 1 "${keeper_attempts}"); do
    if [ "$(docker inspect --format '{{.State.Running}}' "${updater}")" != "true" ]; then
      echo "updater stopped before it became healthy" >&2
      return 1
    fi
    if docker exec "${updater}" node updater.mjs --healthcheck; then
      if grep -q '"event":"updater.crashed"' <<<"$(docker logs "${updater}" 2>&1)"; then
        echo "the updater crashed" >&2
        return 1
      fi
      echo "updater healthy after ${attempt} attempts"
      return 0
    fi
    sleep 2
  done
  echo "updater not healthy after $((keeper_attempts * 2)) seconds" >&2
  return 1
}

expect_embedded_keeper() {
  local logs
  for attempt in $(seq 1 "${keeper_attempts}"); do
    logs="$(docker logs "${app}" 2>&1)"
    if grep -q '"event":"keeper.started".*"journal":true' <<<"${logs}"; then
      if grep -q '"event":"keeper.step_failed"' <<<"${logs}"; then
        echo "a step of the embedded keeper failed" >&2
        return 1
      fi
      echo "embedded keeper started after ${attempt} attempts"
      return 0
    fi
    sleep 2
  done
  echo "the embedded keeper did not start with a writable login journal" >&2
  return 1
}

expect_startup_status() {
  local status
  status="$(docker cp "${app}:/home/node/.llmhub-startup/status.json" - | tar -xO)"
  if ! jq -e '.version == 1 and .state == "starting" and (.bootId | type == "string")' <<<"${status}" >/dev/null; then
    echo "an older updater cannot read the startup status: ${status}" >&2
    return 1
  fi
  echo "startup status readable at /home/node/.llmhub-startup/status.json"
}

expect_clean_stop() {
  docker stop --time 60 "${app}" >/dev/null
  local code logs
  code="$(docker inspect --format '{{.State.ExitCode}}' "${app}")"
  if [ "${code}" != "143" ] && [ "${code}" != "0" ]; then
    echo "the app stopped with exit code ${code} instead of draining" >&2
    return 1
  fi
  logs="$(docker logs "${app}" 2>&1)"
  for event in start.stopping server.drained keeper.stopped; do
    if ! grep -q "\"event\":\"${event}\"" <<<"${logs}"; then
      echo "the app stopped without ${event}" >&2
      return 1
    fi
  done
  echo "app drained and stopped with exit code ${code}"
}

expect_json() {
  local path="$1"
  local filter="$2"
  local body
  body="$(curl -fsS --max-time 10 "${base}${path}")"
  if ! jq -e "${filter}" <<<"${body}" >/dev/null; then
    echo "${path} returned ${body}" >&2
    return 1
  fi
  echo "${path} ok"
}

expect_page() {
  local path="$1"
  local status
  status="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "${base}${path}")"
  if [ "${status}" != "200" ]; then
    echo "${path} answered ${status}" >&2
    return 1
  fi
  echo "${path} ok"
}

expect_legacy_prisma() {
  local output
  output="$(docker run --rm --entrypoint node "${image}" ./node_modules/@prisma/prisma7/build/prisma7.js --version)"
  echo "${output}"
  if ! grep -Eiq '^schema engine +: schema-engine-cli [0-9a-f]+' <<<"${output}"; then
    echo "the Prisma 7 CLI cannot run its schema engine" >&2
    return 1
  fi
}

expect_quiet_failure() {
  local label="$1" output code=0
  shift
  output="$("$@" 2>&1)" || code=$?
  if [ "${code}" != "1" ] || [ -n "${output}" ]; then
    echo "${label} exited ${code}: ${output}" >&2
    return 1
  fi
  echo "${label} runs and reports unhealthy without a server"
}

expect_no_node_binary
expect_bun "node as the image user" 1000 docker run --rm "${image}" node -e "${runtime_probe}"
expect_bun "node as root" 0 docker run --rm --user 0:0 "${image}" node -e "${runtime_probe}"
expect_bun "the node entrypoint" 1000 docker run --rm --entrypoint node "${image}" -e "${runtime_probe}"
expect_bun "node with the legacy V8 flags" 1000 docker run --rm "${image}" node --liftoff-only --wasm-lazy-compilation -e "${runtime_probe}"
docker run --rm "${image}" node recover-compatibility.mjs --help
expect_legacy_prisma
expect_quiet_failure "node redactor.mjs --healthcheck" docker run --rm "${image}" node redactor.mjs --healthcheck

docker network create "${name}" >/dev/null
docker run -d --quiet --name "${db}" --network "${name}" \
  -e POSTGRES_USER=llmhub \
  -e POSTGRES_PASSWORD=llmhub \
  -e POSTGRES_DB=llmhub \
  postgres:18-alpine >/dev/null
docker run -d --quiet --name "${app}" --network "${name}" -p 127.0.0.1::3000 --memory 4g \
  -e NODE_ENV=production \
  -e DATABASE_URL="${database_url}" \
  -e APP_SECRET="${app_secret}" \
  "${image}" >/dev/null

wait_ready
expect_json /internal-api/ready '.status == "ready"'
expect_json /internal-api/health '.status == "ok"'
expect_json /internal-api/version ".version == \"${expected_build}\""
expect_page /internal-api/setup
expect_embedded_keeper
expect_startup_status
wait_healthy "${app}"

docker run --rm --network "${name}" --entrypoint node \
  -e NODE_ENV=production \
  -e DATABASE_URL="${database_url}" \
  -e APP_SECRET="${app_secret}" \
  "${image}" migrate-deploy.mjs

docker run -d --quiet --name "${updater}" --network "${name}" --user 0:0 --memory 256m \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e APP_SECRET="${app_secret}" \
  -e LLMHUB_UPDATER_APP_URL="http://${app}:3000" \
  -e LLMHUB_UPDATER_PROJECT="${name}" \
  "${image}" node updater.mjs >/dev/null
wait_updater
docker rm -f -v "${updater}" >/dev/null

expect_clean_stop
docker start "${app}" >/dev/null
wait_ready
expect_json /internal-api/ready '.status == "ready"'
expect_json /internal-api/version ".version == \"${expected_build}\""

expect_backup_tool() {
  local output status=0
  output="$(docker run --rm --network "${name}" \
    -e NODE_ENV=production \
    -e DATABASE_URL="${database_url}" \
    -e APP_SECRET="${app_secret}" \
    "${image}" node backup/backup.mjs list 2>&1)" || status=$?
  if [ "${status}" -ne 1 ] || ! grep -q "No backup storage is set up" <<<"${output}"; then
    echo "the backup tool did not read its settings from the database (exit ${status}): ${output}" >&2
    return 1
  fi
  docker run --rm -e PGPASSWORD=llmhub --network "${name}" "${image}" sh -c \
    "pg_dump --format=custom --compress=zstd:3 --host=${db} --username=llmhub llmhub > /tmp/smoke.dump && pg_restore --file=/dev/null /tmp/smoke.dump"
  echo "the backup tool and the PostgreSQL client work"
}
expect_backup_tool

docker run -d --quiet --name "${keeper}" --network "${name}" -v /login-journal --memory 256m \
  -e NODE_ENV=production \
  -e DATABASE_URL="${database_url}" \
  -e APP_SECRET="${app_secret}" \
  "${image}" node --liftoff-only --wasm-lazy-compilation keeper/keeper.mjs >/dev/null
wait_keeper
