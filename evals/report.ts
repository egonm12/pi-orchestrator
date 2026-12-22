import { readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { computeFlip, median, type TokenMap } from "./metrics.ts";

export type RunResult = {
  taskId: string;
  arm: string;
  run: number;
  check: { pass: boolean; details?: unknown };
  wallMs: number;
  tokens: TokenMap;
  judgeTokens?: TokenMap;
  error?: string;
};

const subdirs = (d: string) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

function load(dir: string): RunResult[] {
  const results: RunResult[] = [];
  for (const task of existsSync(dir) ? subdirs(dir) : [])
    for (const arm of subdirs(join(dir, task)))
      for (const run of subdirs(join(dir, task, arm))) {
        const file = join(dir, task, arm, run, "result.json");
        if (existsSync(file)) results.push(JSON.parse(readFileSync(file, "utf8")) as RunResult);
      }
  return results;
}

function addTokens(into: TokenMap, from: TokenMap | undefined) {
  for (const [model, t] of Object.entries(from ?? {})) {
    const x = (into[model] ??= { input: 0, output: 0, cacheRead: 0 });
    x.input += t.input;
    x.output += t.output;
    x.cacheRead += t.cacheRead;
  }
}

export function generateReport(dir: string): string {
  const results = load(existsSync(join(dir, "runs")) ? join(dir, "runs") : dir);
  const byTask = new Map<string, Map<string, RunResult[]>>();
  for (const r of results) {
    const arms = byTask.get(r.taskId) ?? new Map<string, RunResult[]>();
    arms.set(r.arm, [...(arms.get(r.arm) ?? []), r]);
    byTask.set(r.taskId, arms);
  }
  const out: string[] = ["# Eval report", ""];
  for (const [task, arms] of [...byTask].sort(([a], [b]) => a.localeCompare(b))) {
    out.push(`## ${task}`, "", "| Arm | Pass | Median wallMs | Tokens (provider/model: input / output / cacheRead) |", "| --- | --- | --- | --- |");
    const passes = new Map<string, boolean[]>();
    for (const [arm, rs] of [...arms].sort(([a], [b]) => a.localeCompare(b))) {
      const p = rs.map((r) => r.check.pass);
      passes.set(arm, p);
      const tokens: TokenMap = {};
      for (const r of rs) addTokens(tokens, r.tokens);
      const tok = Object.entries(tokens).sort(([a], [b]) => a.localeCompare(b))
        .map(([m, t]) => `${m}: ${t.input} / ${t.output} / ${t.cacheRead}`).join("<br>") || "none";
      out.push(`| ${arm} | ${p.filter(Boolean).length}/${p.length} | ${median(rs.map((r) => r.wallMs))} | ${tok} |`);
    }
    out.push("");
    const names = [...passes.keys()];
    for (let i = 0; i < names.length; i++)
      for (let j = i + 1; j < names.length; j++)
        if (computeFlip(passes.get(names[i]!)!, passes.get(names[j]!)!)) out.push(`- Flip: ${names[i]} vs ${names[j]}`);
    if (out.at(-1) !== "") out.push("");
  }
  out.push("## Arm totals", "", "| Arm | Median wallMs | Provider/model | Input | Output | Cache read |", "| --- | --- | --- | --- | --- | --- |");
  for (const arm of [...new Set(results.map(r => r.arm))].sort()) {
    const rs = results.filter(r => r.arm === arm);
    const tokens: TokenMap = {}, judge: TokenMap = {};
    for (const r of rs) { addTokens(tokens, r.tokens); addTokens(judge, r.judgeTokens); }
    for (const [model, t] of Object.entries(tokens)) out.push(`| ${arm} | ${median(rs.map(r => r.wallMs))} | ${model} | ${t.input} | ${t.output} | ${t.cacheRead} |`);
    for (const [model, t] of Object.entries(judge)) out.push(`| ${arm} judge (excluded above) | - | ${model} | ${t.input} | ${t.output} | ${t.cacheRead} |`);
  }
  out.push("", "Tokens count persisted assistant messages and usage entries across main and worker session files, deduplicating shared fork history. Internal judges without persisted usage and compaction without provider/model attribution are not included. Research grading is separate. Errors count as failed runs.", "");
  return out.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node evals/report.ts <dir>");
    process.exit(1);
  }
  const markdown = generateReport(dir);
  writeFileSync(join(dir, "report.md"), markdown);
  console.log(markdown);
}
