import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";

export default async function check(ctx: { workdir: string; answer: string }): Promise<{ pass: boolean; details: string }> {
  const test = join(ctx.workdir, "src/routing/effort-judge.test.ts");
  await mkdir(join(ctx.workdir, "src/routing"), { recursive: true });
  await copyFile(join(import.meta.dirname, "hidden/effort-judge.test.ts"), test);
  const run = (args: string[]) => new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn("npm", args, { cwd: ctx.workdir, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => output += chunk);
    child.on("close", code => resolve({ code, output }));
  });
  const targeted = await run(["exec", "node", "--test", "src/routing/effort-judge.test.ts"]);
  if (targeted.code !== 0) return { pass: false, details: `effort-judge tests failed (${targeted.code}): ${targeted.output}` };
  const suite = await run(["test"]);
  if (suite.code === 0) return { pass: true, details: "effort-judge test and npm test passed" };
  // npm test already fails at the starting ref (and at the fix commit 6d46d37), so only new failures count.
  const baseline = new Set<string>(JSON.parse(await readFile(join(import.meta.dirname, "baseline-failures.json"), "utf8")));
  const failing = [...new Set(suite.output.split("\n").filter(l => /^\s*✖ /.test(l) && !l.includes("failing tests"))
    .map(l => l.trim().slice(2).replace(/ \([\d.]+ms\)$/, "")))];
  const added = failing.filter(name => !baseline.has(name));
  return { pass: failing.length > 0 && added.length === 0,
    details: added.length ? `npm test has failures beyond the baseline: ${added.join("; ")}` : failing.length ? `effort-judge test passed; npm test failures are all in the baseline (${failing.length})` : `npm test failed (${suite.code}) without test failures: ${suite.output.slice(-2000)}` };
}
