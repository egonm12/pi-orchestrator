import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectWorktree, worktreeOf } from "./worktree.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });

test("a linked worktree is named by its root, the main working tree and a plain directory have none", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-")));
  try {
    const main = join(root, "main");
    mkdirSync(main);
    git(main, "init", "-q");
    writeFileSync(join(main, "a.txt"), "a");
    git(main, "add", ".");
    git(main, "commit", "-qm", "init");
    const linked = join(root, "feature-x");
    git(main, "worktree", "add", "-q", "-b", "feature-x", linked);
    mkdirSync(join(linked, "sub"));
    const plain = join(root, "plain");
    mkdirSync(plain);

    assert.equal(detectWorktree(linked), "feature-x");
    assert.equal(detectWorktree(join(linked, "sub")), "feature-x", "a subdirectory is in the same worktree");
    assert.equal(detectWorktree(main), undefined);
    assert.equal(detectWorktree(plain), undefined);
    assert.equal(worktreeOf(linked), "feature-x");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detection compares git's directories and asks git once per cwd through worktreeOf", () => {
  assert.equal(detectWorktree("/r/wt", () => ["/r/.git/worktrees/wt", "/r/.git", "/r/wt"]), "wt");
  assert.equal(detectWorktree("/r", () => ["/r/.git", "/r/.git", "/r"]), undefined);
  assert.equal(detectWorktree("/nowhere", () => undefined), undefined);
  assert.equal(worktreeOf("/definitely/not/a/dir"), undefined);
});
