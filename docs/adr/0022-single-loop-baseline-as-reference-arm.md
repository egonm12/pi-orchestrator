---
status: accepted
date: 2026-10-24
---

# Single-loop baseline as the reference arm

Anthropic's article on folding subagents into the main loop reports that a single agent with skills often beat subagent designs on quality, cost and latency, and that routers and planners often do work the model no longer needs. The harness has a handling judge, routing, gates and nudges, but no measurement of whether they beat no harness at all.

We judge the orchestrator against a single loop on the same session model, not against earlier versions of itself. Both arms run headless with `-ne`; the orchestrator arm adds only pi-orchestrator with the owner's real config, at gate level low with live routing. No other extension loads in either arm, context-mode included, so a persistent knowledge base cannot leak answers between runs. Each eval task runs three times per arm in a fresh clone, and the report lists flips with tokens per model and provider. On subscriptions there is no dollar cap: a suite stops on a limit error and resumes later.

Only when the orchestrator arm wins do we ablate its parts (handling judge, routing, gate) one at a time.
