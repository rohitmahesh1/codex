# Codex harness fork

Fork-specific integration code and compatibility checks live here so upstream
engine changes remain easy to review. `main` tracks upstream; `harness` is the
integration branch. Feature PRs target `harness`.

See [architecture and limitations](docs/architecture.md) for the routing boundary,
provider protocol choices, history portability and credential handling.

## Run

Use Node.js 22 or newer and an installed Codex CLI. The launcher starts a private
loopback router for the child process and removes temporary configuration on exit.
It does not overwrite `~/.codex/config.toml` or move existing conversations.

```sh
./harness/bin/codex-harness doctor
./harness/bin/codex-harness models
./harness/bin/codex-harness
./harness/bin/codex-harness resume
./harness/bin/codex-harness exec --model gemini/gemini-helium "Explain this project"
./harness/bin/codex-harness chats
./harness/bin/codex-harness usage --json
```

Set `HARNESS_CODEX_BIN` to select a particular backend executable; otherwise the
launcher uses `codex` from PATH. Both `0.174.0-alpha.17` and `0.177.1` are tested.
The launcher preserves native CLI arguments and permissions. Its app-server mode
supports stdio, which is what the editor extension uses.

## Accounts and models

OpenAI uses your existing `codex login` credentials. DeepSeek and Gemini use
`DEEPSEEK_API_KEY` and `GEMINI_API_KEY`, respectively. The editor must be able to
read these variables, or you can create an owner-only credentials file at
`~/.config/codex-harness/credentials.env`:

```dotenv
DEEPSEEK_API_KEY=your-key
GEMINI_API_KEY=your-key
```

Set that file's permissions to `600`. Values are literal, without shell expansion
or quotes. Existing environment variables take precedence. `HARNESS_ENV_FILE`
selects another credentials file. Never commit credentials to this repository.

Defaults include the native OpenAI catalog plus a DeepSeek and Gemini entry.
With a vendor key present, discovery adds its compatible text-generation models.
Discovery failures retain the configured entries. Media-generation-only models
are excluded because this adapter cannot represent their output. Discovered
capabilities are conservative; configured model metadata takes precedence.

To customize providers, copy [config.example.json](config.example.json) to
`~/.config/codex-harness/config.json`, or set `HARNESS_CONFIG` to an absolute JSON
path. Provider keys are referenced by environment variable name, never embedded
in config. Remove `openai` from `providers` for a third-party-only setup that does
not require native OpenAI authentication. Explicit model entries can set
`reasoningEfforts`, `modalities`, and `contextWindow`.

For a cross-provider child, select its qualified model ID in `spawn_agent`, e.g.
`gemini/gemini-helium`, and use a task message rather than a full-history fork.
The child retains native Codex permission and sandbox inheritance.

## Editor integration

Point the extension's custom CLI setting at this repository's executable:

```json
{
  "chatgpt.cliExecutable": "/absolute/path/to/repo/harness/bin/codex-harness"
}
```

Reload the editor window after changing it. Keep the repository at that path.
This is the extension's development executable setting; validate new extension
versions before adopting them. To return to the original backend, remove the
setting or set it to `null`.

The existing dropdown and conversation UI receive the shared catalog. History
listing includes providers while retaining account/workspace restrictions. The
launcher preserves stored provider identities when resuming old chats.

Native token events feed the existing usage surfaces. `usage` reports additional
local totals; missing counts are marked unknown. This is not provider-wide
billing or a new extension dashboard. Hosted web search and image generation are
disabled in the mixed runtime, and HTTP SSE is used instead of WebSocket
acceleration. Use the original `codex` executable for its complete native feature
set. Other limitations are documented in the architecture notes.

## Compatibility checks

Node.js 22 or newer is required. No npm dependencies are needed.

```sh
HARNESS_TEST_CODEX=/absolute/path/to/codex npm --prefix harness run test:compat
```

Run against both the extension's bundled executable and the CLI executable.
The suite uses a temporary Codex home and a local mock inference server. It never
reads real chat history, calls a paid model, or changes editor settings.

Initial target: extension `26.1201.41126` (bundled Codex `0.174.0-alpha.17`)
and CLI `0.177.1`. These are test targets, not a blanket compatibility guarantee.
In particular, the extension still contains a legacy `thread/rollback` path;
current upstream supports `thread/revert` for paginated threads instead.

Editing changes conversation history, not files changed by earlier tool calls.
The generic extension toast alone does not establish whether a failure occurs in
the frontend, transport, or backend.

For an explicit live check after adding credentials, run
`node harness/bin/smoke-live.mjs MODEL_ID`. This submits one small real provider
turn in an ephemeral chat with read-only permissions. It uses normal provider
usage/credits. It is never run by CI.

## Active-turn editing fix

The reviewed extension rejects editing while a turn is running even when it is
using `thread/revert`, which already interrupts and drains that turn. The small
patch below allows that request only on the paginated/revert path. Legacy
rollback retains its existing guard.

```sh
node harness/bin/patch-extension.mjs check /path/to/openai.chatgpt-extension
node harness/bin/patch-extension.mjs apply /path/to/openai.chatgpt-extension
# Reload the editor window after applying. To undo:
node harness/bin/patch-extension.mjs restore /path/to/openai.chatgpt-extension
```

This optional local patch verifies the exact extension version and bundle hash,
keeps a verified backup, and refuses unfamiliar builds. Extension updates can
replace it; they need a new compatibility review. It does not fix every possible
cause of the generic editing toast. No extension bundle is redistributed here.
