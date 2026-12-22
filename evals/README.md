# Harness evals

Run both arms with the same session model:

```sh
npm run eval -- --tasks 00-smoke --runs 1 --model openai-codex/gpt-6-luna
npm run eval:report evals/results/<timestamp>
npm run eval -- --resume evals/results/<timestamp>
```

Defaults are all tasks, both arms and three sequential runs per task per arm. `--tasks a,b`, `--arms single,orchestrator` and `--runs N` select a subset. With no `--model`, the first invocation uses Pi-Bolt's default; its actual provider/model is saved and pinned for subsequent runs. Resume uses the saved suite settings and skips every existing `result.json`, including failed runs. It makes no call for a skipped run.

Each run copies its fixture into a new temporary directory, initializes Git and commits the starting tree. A task with `source.gitRef` instead uses `git archive` of this repository at that ref and runs `npm ci` when a package manifest exists. Temporary project settings disable agent and provider retries. `--approve` applies those settings. The owner settings are not edited. The temporary directory is removed after checking.

Both arms use `-p --mode json -ne --session-dir <isolated-per-run-directory>`. The original `--no-session` requirement was dropped after verification showed that it also makes workers in-memory and loses their usage. The orchestrator arm adds only the router, guard and subagents extension paths from this checkout. It retains the owner's gate level and live routing configuration. Config snapshots are private, gitignored results: review them before sharing.

## Skills and context

`-ne` does not remove npm-package skills. The real smoke stream includes the context-mode skill from `~/.pi/agent/npm/node_modules`, even with extensions disabled. The runner discovers the skill paths once, records them in `suite.json` and passes `--no-skills` plus the same explicit `--skill` paths in both arms. It does not load the context-mode extension or its persistent knowledge base.

`resources.json` records discovered AGENTS.md content, skills and diagnostics. The raw stream includes completed system messages with prompt sections such as `rules`, `skills` and `orchestrator_protocol`; these preserve what Pi-Bolt actually sent. The first run's skill paths must remain available for resume. Do not edit owner configuration or skill files during a suite.

## Accounting and grading

Each run saves `events.jsonl`, `stderr.txt`, `answer.txt`, `command.json`, `resources.json` and `result.json`. Tokens are input, output and cache-read usage summed by provider/model from persisted assistant messages and attributed usage entries in every main and worker session file. Shared fork-history entries are deduplicated. Streaming updates and repeated event-stream messages are not counted again. The raw stream is retained for inspection rather than added to persisted totals. Wall time measures the session process, excluding fixture preparation and grading.

Worker usage is included from nested `sessions/subagents/` files. `accounting.json` lists the input files. Handling, effort and routing judge calls are counted if they leave attributed usage records; direct internal calls without records cannot be counted. Compaction records without provider/model attribution are excluded. Arm token totals must not be read as complete harness cost when those internal calls run.

Edit tasks run their deterministic `check.ts` after the session exits. Research tasks require `--judge-model provider/model` on another provider. Grading runs immediately after each answer, one call per required fact, with only the answer and that fact as input. Context files, skills, extensions and tools are disabled for the judge. Only an exact `PRESENT` passes a fact; all facts must pass. Judge tokens are reported separately from arm tokens.

On an observable rate/usage-limit error, the runner terminates the process, saves its failed result, stops the suite and prints the resume command. It never retries. Internal extension calls that fail without emitting an error in the parent stream cannot be detected by this reader. The report treats saved errors as failed runs and reports flips only with at least three results per arm and an absolute pass-rate difference of at least two-thirds.

## Smoke verification

Real run: `evals/results/2026-10-24T10-56-48.666Z`, model `openai-codex/gpt-6-luna`, one run per arm.

| Arm | Check | Wall time | Input | Output | Cache read |
| --- | --- | --- | --- | --- | --- |
| single | pass | 6.255 s | 23,274 | 187 | 33,280 |
| orchestrator | pass | 5.449 s | 33,356 | 71 | 16,384 |

The report command wrote `report.md`. Resume skipped both completed runs without making model calls. This is a plumbing check, not evidence of a quality difference.

The smoke did not delegate. A separately authorized orchestrator-only probe outside the task set explicitly required one worker and passed. Its persisted worker session contributed 16,249 input, 238 output and 46,208 cache-read tokens. Combined main-plus-worker totals were 33,829 / 503 / 96,256. Evidence is in `evals/results/worker-accounting-probe/accounting.json`; the main stream includes `subagents` and `subagents_verdict` calls.

Earlier probes failed before producing tokens: the owner's default Anthropic model was out of extra usage, and `openai-codex/gpt-5.4` was unsupported for this ChatGPT account. The first probe exposed a missing limit-error phrase; `out of extra usage` is now covered by a unit test. No further calls used those models.

`npm run typecheck` passed. The seven eval unit tests passed, including a main-plus-worker-plus-judge session fixture with duplicate fork history. Full `npm test` had 14 failures; an isolated HEAD archive had 12 of those failures. Logs are saved as `working-test.log` and `head-test.log` in `evals/results/2026-10-24T10-51-59.175Z`. The additional working-tree failures are `src/budget/task-allowance.test.ts:1237` and `src/routing/tier-classifier.test.ts:412`. These files were not changed for the eval runner.
