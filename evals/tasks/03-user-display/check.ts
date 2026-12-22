import { execFileSync } from "node:child_process";
export default async ({ workdir }: {workdir:string; answer:string}) => { try { execFileSync("node", ["--test"], {cwd:workdir, stdio:"pipe"}); return {pass:true,details:"tests pass"}; } catch { return {pass:false,details:"tests fail"}; } };
