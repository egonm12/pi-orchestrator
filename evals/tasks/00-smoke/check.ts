import { readFile } from "node:fs/promises";
export default async function check(ctx: { workdir: string; answer: string }) {
  const actual = await readFile(`${ctx.workdir}/message.txt`, "utf8");
  return { pass: actual === "hello eval\n", details: JSON.stringify(actual) };
}
