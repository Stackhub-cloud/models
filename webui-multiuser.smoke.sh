#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
model="stackhub-models-fixture-$$"
web="stackhub-webui-fixture-$$"
cleanup() {
  docker rm -f "$web" "$model" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
address=${MODELS_FIXTURE_HOST:-127.0.0.1}
mkdir -p "$work/runtime"
for module in multi-user local-owner local-connect models-setup-page server codex-device codex-device.fixture codex-tools model-preferences provider-connections webui-multiuser.fixture; do
  cp "$module.mjs" "$work/runtime/$module.mjs"
done
node prepare-webui.mjs "$work/profile" --chatgpt-sso-multiuser
node -e 'require("node:fs").writeFileSync(process.argv[1],"K".repeat(43))' "$work/fixture-key"
image=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1])).image.name)' "$work/profile/webui/.block")

docker create --name "$model" -p "$address::15585" node:22-alpine node /tmp/runtime/webui-multiuser.fixture.mjs >/dev/null
docker cp "$work/runtime" "$model:/tmp/runtime"
docker start "$model" >/dev/null
url=http://$(docker port "$model" 15585/tcp)
docker create --name "$web" --network "container:$model" --tmpfs /app/backend/data \
  -e WEBUI_URL=https://chat-multi.microstacks.local -e WEBUI_AUTH=true -e WEBUI_AUTH_COOKIE_SECURE=true \
  -e WEBUI_AUTH_TRUSTED_EMAIL_HEADER=X-StackHub-WebUI-User -e ENABLE_LOGIN_FORM=false -e DEFAULT_USER_ROLE=user \
  -e ENABLE_PERSISTENT_CONFIG=False -e ENABLE_OLLAMA_API=false -e ENABLE_BASE_MODELS_CACHE=false \
  -e ENABLE_VERSION_UPDATE_CHECK=false -e OFFLINE_MODE=true -e USE_SLIM_DOCKER=true \
  -e OPENAI_API_BASE_URL=http://127.0.0.1:18193/v1 -e OPENAI_API_KEY=fixture-unneeded \
  -e 'OPENAI_API_CONFIGS={"0":{"auth_type":"none"}}' -e STACKHUB_PRIVATE_MODELS_URL=http://127.0.0.1:18193/v1 \
  -e STACKHUB_MODELS_ISSUER=https://stackhub-oauth.onrender.com -e STACKHUB_MODELS_KEY_FILE=/tmp/fixture-key \
  -e WEBUI_SECRET_KEY=fixture-openwebui-local-key-only --entrypoint bash "$image" -ec \
  'python3 /tmp/webui-identity.py /app/backend/open_webui && exec bash start.sh' >/dev/null
docker cp webui-identity.py "$web:/tmp/webui-identity.py"
docker cp "$work/fixture-key" "$web:/tmp/fixture-key"
docker start "$web" >/dev/null

ready=0
for _ in {1..90}; do
  if curl --noproxy '*' -fsS --max-time 2 -o /dev/null \
    -H 'Cookie: __Host-stackhub_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' "$url/health" 2>/dev/null; then
    ready=1
    break
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$web")" != true ]; then break; fi
  sleep 1
done
if [ "$ready" != 1 ] || ! node webui-multiuser.smoke.mjs "$url"; then
  docker logs --tail 45 "$web"
  docker logs --tail 25 "$model"
  exit 1
fi
