# Runtime boundary

The harness keeps Codex's agent loop, tool execution, permission checks, local
history, CLI and app-server protocol. A process-local Responses router handles
model selection and provider wire formats. Fork-specific code stays under
`harness/`; no Rust runtime patches or replacement conversation database are
required for provider routing.

```
VS Code extension -- app-server stdio -- Codex runtime -- local router -- OpenAI
CLI ---------------------------------- Codex runtime -- local router -- DeepSeek
                                                                    -- Gemini
```

OpenAI model IDs remain unchanged. Other providers use `provider/model` IDs.
The same catalog drives the dropdown, CLI selector and permitted child models.
Codex sees one configured runtime provider; the router records the actual
provider per inference request. A child changes its model selection, so Codex's
existing permission and role restrictions remain intact. Full-history forks
retain Codex's existing model-override restrictions; use a new child with a task
message to select another provider.

## Provider protocols

- OpenAI: forward Responses SSE to the native subscription or API endpoint.
  Codex resolves and refreshes credentials; the router does not read token files.
- DeepSeek: use its [Responses API](https://api-docs.deepseek.com/guides/responses_api/).
  Flatten tool namespaces and restore them in returned tool calls. Developer
  messages become system messages to preserve their priority across DeepSeek
  models. Unsupported server tools fail explicitly.
- Gemini: adapt [streamGenerateContent](https://aistudio.google.com/api-reference/generate-content).
  Convert text, inline images, function/custom tools, tool results, usage and
  streaming output. Persist opaque tool continuation signatures separately and
  replay them unchanged only to the same provider/model. Never synthesize a
  signature or expose it in conversation text.

The router binds only loopback, uses an unpredictable per-process URL, rejects
browser Origin requests, bounds request/event sizes, and cancels upstream work
when its client disconnects. OpenAI credentials are forwarded only to fixed
OpenAI hosts. Other providers receive only their own configured API key. Redirects
are rejected. Credentials never enter the model catalog or usage ledger.

## History and usage

Chats remain in the user's existing Codex home. Ordinary messages and tool
results can cross providers. Foreign tool exchanges become descriptive history
when Gemini cannot safely replay their native continuation metadata. Opaque
reasoning is never translated. Provider-specific compacted history cannot always
cross providers; the router reports that limitation instead of silently dropping
the conversation.

Usage flows through native Codex token events. The local JSONL ledger stores
counts, request identifiers, provider/model and available thread/turn ancestry.
It contains no prompt or tool text. Counts are observations from this harness,
not an account billing statement. Missing usage remains unknown. Subagent requests
are recorded once; parent token totals are not added again. Account quotas and
cost panels cannot be invented when providers or the closed extension do not
expose the necessary interfaces.

## Initial limits

- Live vendor inference still requires the user's keys and an authenticated
  smoke test. Mocked protocol tests do not establish vendor model quality or
  availability.
- Provider endpoints and model capabilities change. Configuration/discovery must
  advertise only supported controls. Hosted search, image generation, audio,
  realtime and provider-specific server tools need separate adapters.
- The initial router uses HTTP SSE. WebSocket acceleration is disabled in its
  catalog. Remote compaction is disabled for this mixed runtime; ordinary local
  Codex compaction remains available.
- The closed extension owns its visual layout and some history filters. A
  version-checked optional patch addresses the confirmed active-turn edit guard.
  Other frontend-only failures need separate investigation.
