import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const tasksDir = join(import.meta.dirname, "tasks");
const tasks = readdirSync(tasksDir).filter((id) => /^\d{2}-/.test(id) && Number(id.slice(0, 2)) >= 1 && Number(id.slice(0, 2)) <= 10).sort();
let failed = false;
for (const id of tasks) {
  const dir = join(tasksDir, id);
  const meta = JSON.parse(await (await import("node:fs/promises")).readFile(join(dir, "task.json"), "utf8"));
  if (meta.kind !== "edit") continue;
  const checkModule = await import(pathToFileURL(join(dir, "check.ts")).href);
  const check = checkModule.default as (ctx: { workdir: string; answer: string }) => Promise<{ pass: boolean; details: string }>;
  const run = async (overlay: boolean) => {
    const workdir = mkdtempSync(join(tmpdir(), `${id}-`));
    try {
      cpSync(join(dir, "fixture"), workdir, { recursive: true });
      if (overlay) cpSync(join(dir, "solution"), workdir, { recursive: true });
      return await check({ workdir, answer: "" });
    } finally { rmSync(workdir, { recursive: true, force: true }); }
  };
  const untouched = await run(false);
  const solved = await run(true);
  const pass = !untouched.pass && solved.pass;
  console.log(`${id}: untouched=${untouched.pass} solution=${solved.pass} ${pass ? "PASS" : "FAIL"}`);
  if (!pass) failed = true;
}
if (failed) process.exitCode = 1;
