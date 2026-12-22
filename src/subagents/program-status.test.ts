import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerBoard, type NewWorker } from "./worker-board.ts";
import { BackgroundWorkStatus, formatProgramStatus, RESTING_DELAY_MS } from "./program-status.ts";

// The working report while background workers run: a real worker board, fed
// as the subagents extension feeds it, and a clock of queued callbacks, run
// with `tick(ms)`. Each report is read back as its decoded state and message.

function harness() {
  const board = new WorkerBoard();
  const written: string[] = [];
  let now = 0;
  const queue: { at: number; run: () => void }[] = [];
  const status = new BackgroundWorkStatus(board, {
    write: (sequence) => { written.push(decode(sequence)); },
    later: (run, ms) => { queue.push({ at: now + ms, run }); },
    sessionName: () => "Branch info",
  });
  board.subscribe(() => status.update());
  const tick = (ms = 0) => {
    now += ms;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      if (next === undefined || next.at > now) return;
      queue.shift();
      next.run();
    }
  };
  return { board, status, written, tick };
}

function decode(sequence: string): string {
  const body = /^\x1b\]7501;(.*)\x1b\\$/.exec(sequence)?.[1];
  assert.ok(body, `an OSC 7501 report: ${JSON.stringify(sequence)}`);
  const pairs = Object.fromEntries(body.split(":").map((pair) => pair.split("=", 2) as [string, string]));
  const message = pairs.msg === undefined ? "" : ` ${Buffer.from(pairs.msg, "base64").toString("utf8")}`;
  return `${pairs.state}${message}`;
}

function worker(board: WorkerBoard) {
  return board.add({ task: "look", label: undefined, model: { kind: "routed", tier: "standard", model: "m", effort: "low" } } as unknown as NewWorker);
}

test("pi's format: state, app and a base64 message without control characters", () => {
  assert.equal(formatProgramStatus({ state: "working", message: "a\nb" }), `\x1b]7501;state=working:app=pi:msg=${Buffer.from("a b").toString("base64")}\x1b\\`);
  assert.equal(formatProgramStatus({ state: "idle" }), "\x1b]7501;state=idle:app=pi\x1b\\");
});

test("a worker still running when the orchestrator settles reports working, and done once it ends without a turn", () => {
  const { board, status, written, tick } = harness();
  board.setOrchestratorState("running");
  status.started();
  const feed = worker(board);
  feed.started();
  tick();
  assert.deepEqual(written, [], "nothing while the orchestrator's run reports working itself");
  board.setOrchestratorState("idle");
  status.settled(false);
  tick();
  assert.deepEqual(written, ["working Branch info"]);
  feed.ended({ state: "completed" });
  tick();
  assert.deepEqual(written, ["working Branch info"], "the resting state waits for a run the notice may start");
  tick(RESTING_DELAY_MS);
  assert.deepEqual(written, ["working Branch info", "done Branch info"]);
});

test("a run the last worker's notice starts reports itself: no done in between", () => {
  const { board, status, written, tick } = harness();
  const feed = worker(board);
  status.settled(false);
  tick();
  assert.deepEqual(written, ["working Branch info"]);
  feed.ended({ state: "completed" });
  tick();
  board.setOrchestratorState("running");
  status.started();
  tick(RESTING_DELAY_MS);
  assert.deepEqual(written, ["working Branch info"]);
  board.setOrchestratorState("idle");
  status.settled(false);
  tick(RESTING_DELAY_MS);
  assert.deepEqual(written, ["working Branch info"], "pi reported its own done; no worker runs");
});

test("an aborted run rests idle once its workers end", () => {
  const { board, status, written, tick } = harness();
  const feed = worker(board);
  status.settled(true);
  tick();
  feed.ended({ state: "aborted" });
  tick();
  tick(RESTING_DELAY_MS);
  assert.deepEqual(written, ["working Branch info", "idle"]);
});

test("an open dialog keeps pi's blocked report; working returns when it closes", () => {
  const { board, status, written, tick } = harness();
  worker(board);
  status.settled(false);
  tick();
  status.dialogOpened();
  board.setOrchestratorState("idle");
  worker(board);
  tick(RESTING_DELAY_MS);
  assert.deepEqual(written, ["working Branch info"]);
  status.dialogClosed();
  tick();
  assert.deepEqual(written, ["working Branch info", "working Branch info"]);
});

test("no workers: nothing is written over pi's reports", () => {
  const { status, written, tick } = harness();
  status.settled(false);
  status.dialogOpened();
  status.dialogClosed();
  tick(RESTING_DELAY_MS * 2);
  assert.deepEqual(written, []);
});
