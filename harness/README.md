# Codex harness fork

Fork-specific integration code and compatibility checks live here so upstream
engine changes remain easy to review. `main` tracks upstream; `harness` is the
integration branch. Feature PRs target `harness`.

See [architecture and limitations](docs/architecture.md) for the routing boundary,
provider protocol choices, history portability and credential handling.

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
