# Models block

The Models service exports `127.0.0.1:18193` to its parent block. Applications
keep their existing clients and configure one local URL:

| Existing client | Base URL |
| --- | --- |
| Ollama | `http://127.0.0.1:18193` |
| OpenAI-compatible | `http://127.0.0.1:18193/v1` |

### Local inference

Generate the service and optional Ollama child under an existing stack:

```sh
node prepare.mjs --mount path/to/your-stack/models --ollama --local-only --allow-pull
```

`--allow-pull` is an explicit operator opt-in: omit it when the parent
should be able to chat with installed models but not download new ones.
The block forwards the native Ollama version, list, show, chat, generate,
and running-model routes. Pulls, when enabled, preserve Ollama's progress
stream. Push, delete, and arbitrary registry URLs are not exposed.
Ollama cloud mode is disabled and weights persist in the `ollama-models` volume.

Native clients use the model name they get from Ollama. OpenAI clients see
the same local model as `ollama/<name>`. A local request never falls back
to a cloud provider. The endpoint is a private capability for the parent
block; do not publish it through your public router.

### Cloud and mixed inference

For cloud-only inference, mount the generated [`.block`](.block) as
`models/.block` under any app's Block Stack:

```sh
mkdir -p path/to/your-stack/models
cp .block path/to/your-stack/models/.block
```

Omit `--local-only` in the generator to offer cloud models alongside Ollama.
An OpenAI client without a StackHub grant gets only the local catalog.
Stock clients can use their usual API-key field to pass a grant, but the local
endpoint alone does not give the app the signed-in person's cloud identity.

The manifest uses a pinned official Node Alpine image.
It does not require a separate custom image or an installation script.
Set `MODELS_STACKHUB_ORIGIN` in the manifest to the HTTPS issuer used by
the app's sign-in. Add the loopback endpoint to the parent's startup
requirements if the parent needs Models immediately.

For cloud inference, the caller's server must supply the signed-in user's
StackHub **model grant** as the OpenAI API key. Never expose the grant to the
browser or configure it as a shared stack key. The grant, not a supplied
email, determines the account.

- `GET /v1/models` returns the caller's catalog with IDs such as
  `openai/gpt-6.2-sol`, `anthropic/claude-…`, or `gemini/gemini-…`.
- `POST /v1/chat/completions` supports Ollama, OpenAI, Gemini, and Claude, with
  streaming and function tools. The Claude adapter supports text; it does not
  emulate the complete OpenAI API.
- `POST /v1/responses` supports OpenAI models; this pass-through disables
  saving responses at the provider.

StackHub only lists models and releases the matching provider credential.
This block calls the provider directly and never returns provider keys to the
app. Access stops for new requests when the user disconnects or the grant is
revoked or expires.

If using the StackHub Auth companion to obtain grants, add the app's exact
HTTPS .local origin to `STACKHUB_MODEL_APP_ORIGINS` and enable its model grants.
Ollama downloads and local inference do not depend on that companion or StackHub.

### Connect ChatGPT on a Mac

The `chatgpt-local` preview combines stock Open WebUI, Models, and Ollama.
This profile is built for Apple Silicon and a single local user. Deploy on
the same Mac as your browser and keep ingress bound to `127.0.0.1`. Do not
deploy this profile to `0.0.0.0`.

```sh
stack deploy 'github.com/Stackhub-cloud/models?ref=chatgpt-local' 127.0.0.1
```

Open [Open WebUI](http://127.0.0.1:14555/). On first use it opens the local
**Connect ChatGPT** page. Click **Continue with ChatGPT**, copy the code,
and enter it on OpenAI's verification page. The local page automatically
returns to Open WebUI after approval. Create Open WebUI's normal local
admin account on first use and pick a `chatgpt/` model in a new chat. To use
only Ollama, select **Open WebUI without ChatGPT** instead. No OpenAI API
key or StackHub account is needed.

The [Models Codex image](Dockerfile.codex) bundles Codex App Server and
the generated profile pins its ARM64 image by digest. Codex manages its
own device authorization and stores the session under `/models-state/codex`
on the existing `models-local-chatgpt` volume. Keep that volume when
replacing the stack. Users of the older browser-OAuth preview need to
approve a new code once; the old credential format is not imported.

Open WebUI uses the usual loopback OpenAI-compatible endpoint. This local
preview supports text chat and streaming, not tools or an API billing
fallback. Manage or disconnect ChatGPT from [the local connection page](http://127.0.0.1:14555/models/connect).

### Mac preview with StackHub sign-in

The `chatgpt-sso` profile is separate from the localhost preview and uses
new volumes. Deploy on Apple Silicon with trusted Microstacks local HTTPS:

```sh
stack deploy 'github.com/stackhub-cloud/models?ref=chatgpt-sso' chat.microstacks.local
```

Open [chat.microstacks.local](https://chat.microstacks.local) in the same
browser profile as StackHub staging. Auth reuses the existing StackHub
session if available, redirects to local ChatGPT setup, and checks Models
over its `127.0.0.1:18191` link when the browser returns to `/login/complete`.
The **Models** page connects ChatGPT by device code only. Anthropic and
Google Gemini use their own API keys. Existing OpenAI API connections still
work and can be disconnected. Credentials stay on the deployment's Models
volume and calls go directly to the provider.
**Local models** reads the Mac's OpenAI-compatible server at
`http://host.edge.microstacks.local:11434/v1` by default and lists its models
automatically at the top while the host API is reachable.
Older releases fall back to
`com.microstacks.edge.local` only when the usual name fails to resolve.
No cloud key is sent to the host.
The setup page keeps your saved model selected when it is available. Otherwise
it preselects the first local model, or a recommended hosted model when no
local models are available. Select **Continue** to save the
choice. If the list is empty, choose **Continue without a model**.
Open WebUI selects `models/default`; the Models block resolves this ID to
your saved choice. You can change the choice from `/models/connect`
without reconnecting ChatGPT or changing app settings.
Stock Open WebUI calls the same Models instance on its private
`127.0.0.1:18193/v1` link and forwards the browser's session cookie.

The preview runs on a single Mac Sandbox node so Auth and Models can share
a local read-only session projection from Models' perspective. The first
signed-in user to open setup owns the installation. Another account cannot
claim its model access. Signing out revokes access to the stack, not the
saved ChatGPT connection. The local 127.0.0.1 preview is not migrated or replaced.

### Multi-user Open WebUI preview

On a Mac with Microstacks local HTTPS configured, deploy the separate preview
to run one Open WebUI for multiple StackHub accounts:

```sh
stack deploy 'github.com/stackhub-cloud/models?ref=chatgpt-sso-multiuser' chat-multi.microstacks.local
```

Open `https://chat-multi.microstacks.local`. Each user signs in to StackHub,
connects their own model provider, and chooses their own default. ChatGPT uses
device codes. This profile uses fresh volumes and does not change DaMail or the
single-owner Open WebUI preview. It does not include a shared Ollama backend.

Only the private Models connection receives the verified StackHub subject.
Models verifies the app credential and the live StackHub session, then looks
up connections and defaults under that account. The Open WebUI patch is tied
to the pinned image and keeps model catalogs out of shared caches. Use the
Stack router as the only ingress to Open WebUI. Direct API clients without a
StackHub browser session are not supported in this preview.

The smoke test runs a disposable Open WebUI with synthetic StackHub sessions
and model providers: `bash webui-multiuser.smoke.sh`.

### Mail app previews

DaMail and Inbox Zero's `models-onboarding` branches use the same setup
page after StackHub sign-in. Each stack has one private Models block;
Auth checks it over loopback, and the mail app uses `models/default` over
its private OpenAI-compatible dependency. The default is stored per
deployment. Existing Gmail and Microsoft connection flows are unchanged.
DaMail reads the shared gateway's live model catalog when its assistant
opens. Pick any available model per conversation or use `models/default`
to follow the selection made during setup.

In the updated DaMail preview, ChatGPT can request mail tools through
the private Models client. DaMail executes the tools with the signed-in
user's permissions; Models does not connect to the mailbox. Mail AI
features can send tool results to the selected model. Skip setup to
leave model access disabled.

### Try in stock Open WebUI

The `open-webui-staging` branch is a deployable Stack for the StackHub
OAuth staging service. Check that
[`/api/my-models/app/health`](https://stackhub-oauth.onrender.com/api/my-models/app/health)
returns `{"ok":true,"provider":"portkey"}` and that your Anthropic connection is already listed
under **Settings → My Models** on that same StackHub instance if you are
testing Anthropic. Then deploy on a Mac with local HTTPS support:

```sh
stack deploy 'github.com/Stackhub-cloud/models?ref=open-webui-staging' models-webui.microstacks.local
```

Open [models-webui.microstacks.local](https://models-webui.microstacks.local),
sign in with the same StackHub account, and use the stock Open WebUI model
picker. When hosted ChatGPT is enabled on StackHub, connect ChatGPT in
My Models before deploying. The existing StackHub browser session completes
the Open WebUI handoff automatically. Choose a `chatgpt/` model in the
stock picker. The Models block forwards an account-scoped StackHub grant,
not an OpenAI credential. If hosted ChatGPT is disabled on staging, the
separate Codex local preview still owns its credentials and calls OpenAI directly.

Pull `smollm2:135m` from the Ollama connection, and use an
`anthropic/` model to test your existing connection. Ollama stays local;
API-key and hosted provider connections use StackHub's Portkey gateway.
The staging profile does not retrieve or expose provider keys. This preview locks to the first
successfully authenticated StackHub account and stores the owner on a
volume. The verified browser session is forwarded only on the private
Models connection. A provider connection from another app or another
StackHub environment is not automatically copied into staging.

For independent protocol testing without the staging deployment, the
disposable fixture below remains available.

On a Docker host, run from this checkout:

```sh
sh smoke.sh --anthropic --webui
```

Enter an Anthropic API key at the hidden prompt. Open
`http://127.0.0.1:3080` on the Docker host and create a temporary admin
account. Both connections are configured through stock Open WebUI's
environment settings. In Admin Settings > Connections, use the Ollama
connection's model download action to pull `smollm2:135m`. Start a chat
with that model, then select an `anthropic/` model in a new chat. Both
use the same private Models service.

For a remote Linux Docker host, tunnel the UI with
`ssh -N -L 3080:127.0.0.1:3080 user@docker-host` in a second terminal.
Press Ctrl-C in the smoke-test terminal to remove its containers and data.

The live Claude call is billable. This fixture uses a disposable test
grant instead of StackHub; Open WebUI receives that grant, not the
Anthropic key. The key is not part of the image, manifest, or Git checkout.
This does not verify live StackHub account linking.

For a headless check, including on Mac Sandbox:

```sh
node prepare.mjs --check
node --test server.test.mjs
sh smoke.sh                        # Real Ollama, no API key needed
sh smoke.sh --anthropic             # Real Ollama and live Anthropic
```

Use your existing Docker environment or set
`DOCKER_HOST=tcp://127.0.6.7:1983` for Mac Sandbox. By default the live
test chooses an available Haiku model. To select another model, set
`MODELS_TEST_ANTHROPIC_MODEL` to its provider model ID.
