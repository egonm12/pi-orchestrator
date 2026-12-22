import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sumTokens, finalAnswer, shouldSkipRun, computeFlip, isLimitError, sumSessionTokens } from "../../evals/metrics.ts";
import { generateReport } from "../../evals/report.ts";

const msg = (provider: string, model: string, input: number, output: number, cacheRead: number, text = "x") => ({
  role: "assistant", provider, model, content: [{ type: "text", text }], usage: { input, output, cacheRead },
});
const jsonl = (...e: unknown[]) => e.map((x) => JSON.stringify(x)).join("\n");

const stream = jsonl(
  { type: "message_update", message: msg("a", "m", 999, 999, 999) },
  { type: "message_end", message: msg("a", "m", 10, 5, 2, "first") },
  { type: "message_end", message: { role: "user", content: "hi", usage: { input: 50, output: 50, cacheRead: 50 } } },
  { type: "message_end", message: msg("b", "n", 1, 1, 1) },
  { type: "message_end", message: msg("a", "m", 20, 7, 3, "final") },
  { type: "agent_end", messages: [msg("a", "m", 10, 5, 2), msg("a", "m", 20, 7, 3)] },
);

test("sumTokens sums assistant message_end per model and ignores updates and agent_end", () => {
  assert.deepEqual(sumTokens(stream), {
    "a/m": { input: 30, output: 12, cacheRead: 5 },
    "b/n": { input: 1, output: 1, cacheRead: 1 },
  });
});

test("limit detection includes the actual Anthropic extra-usage error", () => {
  assert.equal(isLimitError("You\u0027re out of extra usage. Ask your workspace admin to add more so you can keep going."), true);
  assert.equal(isLimitError("429 Too many requests"), true);
  assert.equal(isLimitError("usage limit reached"), true);
  assert.equal(isLimitError("ordinary error"), false);
});

test("session accounting includes worker and judge files without repeating fork history", () => {
  const main = { type: "message", id: "main-1", message: msg("a", "main", 10, 5, 2) };
  const worker = { type: "message", id: "worker-1", message: msg("b", "worker", 20, 7, 3) };
  const judge = { type: "usage", id: "judge-1", provider: "c", model: "judge", kind: "judge", usage: { input: 4, output: 1, cacheRead: 0 } };
  assert.deepEqual(sumSessionTokens([jsonl(main), jsonl(main, worker), jsonl(judge)]), {
    "a/main": { input: 10, output: 5, cacheRead: 2 },
    "b/worker": { input: 20, output: 7, cacheRead: 3 },
    "c/judge": { input: 4, output: 1, cacheRead: 0 },
  });
});

test("finalAnswer returns the last assistant message text", () => {
  assert.equal(finalAnswer(stream), "final");
  assert.equal(finalAnswer(""), "");
});

test("computeFlip needs >=3 results per arm and a >=2/3 gap", () => {
  assert.equal(computeFlip([true, true, true], [false, false, false]), true);
  assert.equal(computeFlip([true, true, true], [true, false, false]), true);
  assert.equal(computeFlip([true, true, true], [true, true, false]), false);
  assert.equal(computeFlip([true, true], [false, false]), false);
  assert.equal(computeFlip([true, true, true], [false, false]), false);
});

test("shouldSkipRun skips when result.json exists", () => {
  const d = mkdtempSync(join(tmpdir(), "evals-"));
  const p = join(d, "result.json");
  assert.equal(shouldSkipRun(p), false);
  writeFileSync(p, "{}");
  assert.equal(shouldSkipRun(p), true);
});

test("generateReport summarises pass counts, flips, tokens, median wallMs", () => {
  const d = mkdtempSync(join(tmpdir(), "evals-"));
  const put = (arm: string, run: number, pass: boolean, wallMs: number) => {
    const dir = join(d, "t1", arm, String(run));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "result.json"), JSON.stringify({
      taskId: "t1", arm, run, check: { pass, details: "" }, wallMs, tokens: { "a/m": { input: 1, output: 2, cacheRead: 3 } },
    }));
  };
  for (let i = 1; i <= 3; i++) { put("single", i, true, i * 100); put("orch", i, false, 10); }
  const md = generateReport(d);
  assert.match(md, /## t1/);
  assert.match(md, /\| single \| 3\/3 \| 200 \| a\/m: 3 \/ 6 \/ 9 \|/);
  assert.match(md, /\| orch \| 0\/3 \| 10 \|/);
  assert.match(md, /Flip: orch vs single/);
});
