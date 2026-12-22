---
status: accepted
date: 2026-10-23
amends: ADR 0003
---

# The subagent ban list is the only rule that refuses a model by name

The harness held an internal allow list of model names next to the owner's subagent ban list. It was fixed in code, so it lagged behind new models. Routing records of 2026-10-23 showed the effect: the owner had configured `openai-codex/gpt-6.1-sol` for elevated and critical work, the allow list knew only `gpt-6-sol`, and the router dropped the rung. Only Claude rungs were left in those tiers, also when Anthropic was low on usage.

## Decision

- The internal allow list (`HARNESS_MODEL_SCOPE`, `src/models/model-scope.ts`) is gone. A model the owner configured is admitted whatever its name.
- `orchestrator.subagentBanList` is the only rule that refuses a model by name.
- The other checks stay: the model must be installed, have usage left, fit the context window and the task allowance, and go to an approved recipient.
- The router no longer writes the skip reason `allowed-model list`. Older routing records that hold it stay readable.

## Consequences

The ban list ships empty. An owner who relied on the allow list to keep a model out must now ban it.
