# Task 12 evidence

- A worker's working tree is snapshotted before its run and again at finish; differences mark it edited: `src/subagents/editing.ts:118-127`, `src/subagents/editing.ts:157-174`.
- Each worker takes its own snapshots, so a change during overlapping runs appears in each comparison and counts for each: `src/subagents/working-tree.ts:15-16`.
- In a repository, edit/write calls count directly; other editing-kind calls are skipped for direct marking and the final tree comparison catches actual changes. Merely running a command does not count: `src/subagents/editing.ts:145-153`, `src/subagents/editing.ts:157-174`.
- If snapshotting/comparison is unavailable, the latest counted command-rule tool provides the fallback; tool classification says edit/write, ctx_execute, and bash commands that are not read-only or build-test count: `src/subagents/editing.ts:160-166`, `src/subagents/editing.ts:170-174`, `src/subagents/tool-call-kind.ts:5-10`, `src/subagents/tool-call-kind.ts:49-58`.
