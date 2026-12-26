#!/bin/sh
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
with_anthropic=false
with_webui=false
for option in "$@"; do
  case "$option" in
    --anthropic) with_anthropic=true ;;
    --webui) with_webui=true ;;
    *) printf 'Unknown option: %s\n' "$option" >&2; exit 2 ;;
  esac
done
umask 077
work=$(mktemp -d)
run="models-smoke-$$-$(date +%s)"
backend="$run-ollama"
gateway="$run-gateway"
client="$run-client"
webui="$run-webui"
volume="$run-weights"
model=smollm2:135m
tty_state=''
grant=''

cleanup() {
  if [ -n "$tty_state" ]; then stty "$tty_state" < /dev/tty || :; fi
  docker rm -fv "$webui" "$client" "$gateway" "$backend" >/dev/null 2>&1 || :
  docker volume rm "$volume" >/dev/null 2>&1 || :
  rm -r "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if "$with_anthropic"; then
  if [ -z "${ANTHROPIC_API_KEY:-}" ]; then
    tty_state=$(stty -g < /dev/tty)
    printf 'Anthropic API key for this disposable test: ' > /dev/tty
    stty -echo < /dev/tty
    IFS= read -r ANTHROPIC_API_KEY < /dev/tty
    stty "$tty_state" < /dev/tty
    tty_state=''
    printf '\n' > /dev/tty
  fi
  test -n "$ANTHROPIC_API_KEY"
  printf '%s' "$ANTHROPIC_API_KEY" > "$work/credential"
  unset ANTHROPIC_API_KEY
  grant=$(node -p '"stack_models_" + require("node:crypto").randomBytes(32).toString("base64url")')
fi

node "$here/prepare.mjs" --mount "$work/models" --ollama --local-only --allow-pull
model_image=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).image.name' "$work/models/.block")
ollama_image=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).image.name' "$work/models/ollama/.block")
bundle=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).env.find(item => item.key === "MODELS_BUNDLE").value' "$work/models/.block")
launcher=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).args[1].replaceAll("\\$", "$")' "$work/models/.block")
docker volume create "$volume" >/dev/null
set --
if "$with_webui"; then set -- -p "127.0.0.1:${MODELS_TEST_WEBUI_PORT:-3080}:8080"; fi
docker run -d "$@" --name "$backend" -e OLLAMA_NO_CLOUD=1 -v "$volume:/root/.ollama" "$ollama_image" >/dev/null
if "$with_anthropic"; then
  docker create --name "$gateway" --network "container:$backend" -e "MODELS_SMOKE_GRANT=$grant" \
    -e "MODELS_SMOKE_ANTHROPIC_MODEL=${MODELS_TEST_ANTHROPIC_MODEL:-}" "$model_image" node /tmp/smoke-live.mjs >/dev/null
  docker cp "$work/credential" "$gateway:/tmp/models-smoke-key"
  rm "$work/credential"
  docker cp "$here/server.mjs" "$gateway:/tmp/server.mjs"
  docker cp "$here/smoke-live.mjs" "$gateway:/tmp/smoke-live.mjs"
  docker start "$gateway" >/dev/null
else
  docker run -d --name "$gateway" --network "container:$backend" -e MODELS_OLLAMA=1 -e MODELS_OLLAMA_ALLOW_PULL=1 \
    -e MODELS_PORT=18193 -e "MODELS_BUNDLE=$bundle" --entrypoint /bin/sh "$model_image" -ec "$launcher" >/dev/null
fi

run_client() {
  docker run -d --name "$client" --network "container:$backend" "$@" >/dev/null || return
  status=$(docker wait "$client") || return
  docker logs "$client" || return
  docker rm "$client" >/dev/null || return
  [ "$status" = 0 ]
}
native() {
  run_client -e OLLAMA_HOST=http://127.0.0.1:18193 "$ollama_image" "$@"
}
i=0
until native list >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 45 ]; then
    docker logs "$backend" >&2
    docker logs "$gateway" >&2
    exit 1
  fi
  sleep 1
done

if "$with_webui"; then
  webui_image=${MODELS_TEST_WEBUI_IMAGE:-ghcr.io/open-webui/open-webui@sha256:3b7c536d0441ffe9fe38f214f371d294e62e67d1d3dd8fe85bfda2a6379cfbe4}
  docker run -d --name "$webui" --network "container:$backend" -e ENABLE_PERSISTENT_CONFIG=False \
    -e OLLAMA_BASE_URL=http://127.0.0.1:18193 -e OPENAI_API_BASE_URL=http://127.0.0.1:18193/v1 \
    -e "OPENAI_API_KEY=${grant:-ollama}" "$webui_image" >/dev/null
  printf 'Open WebUI (on the Docker host): http://127.0.0.1:%s\n' "${MODELS_TEST_WEBUI_PORT:-3080}"
  printf 'Wait for startup, create a test admin, then use the existing Ollama pull UI and select an anthropic/ model to chat.\n'
  printf 'Press Ctrl-C here when done to remove the temporary containers and test data.\n'
  docker logs -f "$webui"
  exit 0
fi

native pull "$model"
if ! native list | grep -F "$model"; then
  docker logs "$backend" >&2
  docker logs "$gateway" >&2
  exit 1
fi
native run "$model" 'Say hello in one sentence.'
run_client -e "MODELS_SMOKE_GRANT=$grant" "$model_image" node --input-type=module -e '
import assert from "node:assert/strict";
const base = "http://127.0.0.1:18193/v1";
const model = "ollama/" + process.argv[1];
const models = await fetch(base + "/models");
assert.equal(models.status, 200);
assert.ok((await models.json()).data.some(item => item.id === model));
const chat = await fetch(base + "/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer ollama" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "Say hello in one sentence." }],
    max_tokens: 32, stream: true }),
  signal: AbortSignal.timeout(120000),
});
assert.equal(chat.status, 200);
assert.match(chat.headers.get("content-type") || "", /text\/event-stream/);
const output = await chat.text();
assert.match(output, /"content":"[^"]+"/);
assert.match(output, /data: \[DONE\]/);
console.log("OpenAI-compatible client streamed a reply from the downloaded Ollama model.");
const grant = process.env.MODELS_SMOKE_GRANT;
if (grant) {
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + grant };
  const catalog = await fetch(base + "/models", { headers });
  assert.equal(catalog.status, 200, "Anthropic catalog requires a working API key");
  const claude = (await catalog.json()).data.find(item => item.id.startsWith("anthropic/"));
  assert.ok(claude, "no Anthropic model found");
  const reply = await fetch(base + "/chat/completions", {
    method: "POST", headers, body: JSON.stringify({ model: claude.id,
      messages: [{ role: "user", content: "Say hello in a few words." }], max_tokens: 32, stream: true }),
    signal: AbortSignal.timeout(65000),
  });
  assert.equal(reply.status, 200, "Anthropic did not accept the request");
  const stream = await reply.text();
  assert.match(stream, /"content":"[^"]+"/);
  assert.match(stream, /data: \[DONE\]/);
  console.log("OpenAI-compatible client streamed a live reply from " + claude.id + ".");
}
' "$model"
