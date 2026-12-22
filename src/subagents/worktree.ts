import { execFileSync } from "node:child_process";
import { basename, resolve } from "node:path";

// A worker's git worktree (bean 26us), shown in its agent-list row as
// `⎇ <name>`. The worker's launch cwd is the orchestrator session's cwd, so
// that is the one place a worktree is detected: a worker that later cds into
// another worktree is not followed (tracking a bash call's cwd is neither
// cheap nor reliable). The answer is cached per cwd, so no render runs git.

/** The mark that leads a worktree's name in a row. */
export const WORKTREE_MARK = "⎇";

/** Git's three answers for a directory, `--git-dir`, `--git-common-dir` and `--show-toplevel`, one per line. */
function gitPaths(cwd: string): string[] | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000 });
    const lines = out.split(/\r?\n/).filter((line) => line !== "");
    return lines.length === 3 ? lines : undefined;
  } catch {
    return undefined;
  }
}

/** The name of the linked worktree `cwd` is in, the basename of its root, or
 *  `undefined` in the main working tree, outside a repository or without git.
 *  A linked worktree's git dir (`<common>/worktrees/<id>`) differs from the common git dir. */
export function detectWorktree(cwd: string, git: (cwd: string) => string[] | undefined = gitPaths): string | undefined {
  const paths = git(cwd);
  if (paths === undefined) return undefined;
  const [gitDir, commonDir, toplevel] = paths as [string, string, string];
  return resolve(cwd, gitDir) === resolve(cwd, commonDir) ? undefined : basename(toplevel);
}

const cache = new Map<string, string | undefined>();

/** `detectWorktree` for `cwd`, asked of git once. */
export function worktreeOf(cwd: string): string | undefined {
  if (!cache.has(cwd)) cache.set(cwd, detectWorktree(cwd));
  return cache.get(cwd);
}
