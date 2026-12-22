import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasEnded, type WorkerBoardView } from "./worker-board.ts";
import { isWorkerSession } from "./worker-sessions.ts";

// pi reports its state to the terminal with OSC 7501 (pi's
// program-status-reporter): working while a run lasts, then done, error or
// idle once it settles. A background call lets the orchestrator's run settle
// while its workers still run, so a terminal such as Herdr showed the session
// as finished while it was still at work. While the orchestrator is idle and a
// worker is queued or running, this reports working in pi's place, and puts
// pi's resting state back when the last worker ends without starting a turn.
// A run the worker's notice starts reports working itself.
//
// pi tells extensions that a run settled before its reporter hears it, so a
// report is written on the next tick, after pi's own. An open dialog is pi's
// blocked report, which this never overwrites; when the dialog closes pi
// reports its resting state again, and this reports working over it. When the
// last worker ends, its notice usually starts a run at once: the resting state
// waits a moment, so the terminal does not see a short done before working.

/** How long the resting state waits for a run the last worker's notice starts. */
export const RESTING_DELAY_MS = 1500;

/** A status as OSC 7501 carries it, in the states this module reports. */
export interface ProgramStatus {
  readonly state: "working" | "done" | "idle";
  readonly message?: string;
}

/** pi's encoding (pi-tui's formatProgramStatus): the app, and the message in base64 without control characters. */
export function formatProgramStatus(status: ProgramStatus, app = "pi"): string {
  const pairs = [`state=${status.state}`, `app=${app}`];
  const message = (status.message ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, 512);
  if (message) pairs.push(`msg=${Buffer.from(message, "utf8").toString("base64")}`);
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

export interface BackgroundWorkStatusOptions {
  /** Writes one escape sequence to the terminal. */
  readonly write: (sequence: string) => void;
  /** Runs `run` after `ms`, and after pi's own report of the event being handled. */
  readonly later: (run: () => void, ms: number) => void;
  /** The session name pi puts in its working and done reports. */
  readonly sessionName: () => string | undefined;
}

/** Reports working while background workers run and the orchestrator is idle. */
export class BackgroundWorkStatus {
  readonly #board: WorkerBoardView;
  readonly #options: BackgroundWorkStatusOptions;
  /** pi's state at the orchestrator's last settle: done, or idle when it was aborted. */
  #resting: ProgramStatus["state"] = "idle";
  #dialogs = 0;
  /** Whether the last report this wrote was working. */
  #reported = false;
  #pending = false;
  #releasing = false;

  constructor(board: WorkerBoardView, options: BackgroundWorkStatusOptions) {
    this.#board = board;
    this.#options = options;
  }

  /** The orchestrator's run settled; `aborted` as pi's agent_settled says. */
  settled(aborted: boolean): void {
    this.#resting = aborted ? "idle" : "done";
    // pi's report of the settle replaced whatever this wrote last.
    this.#reported = false;
    this.update();
  }

  /** The orchestrator started a run: pi reports working itself. */
  started(): void {
    this.#reported = false;
  }

  dialogOpened(): void {
    this.#dialogs += 1;
    this.#reported = false;
  }

  dialogClosed(): void {
    this.#dialogs = Math.max(0, this.#dialogs - 1);
    // pi reports its resting state as the dialog closes.
    this.#reported = false;
    this.update();
  }

  /** Whether this should be reporting working now. */
  busy(): boolean {
    return this.#board.orchestratorState() === "idle" && this.#board.workers().some((worker) => !hasEnded(worker));
  }

  /** Checks on the next tick, once pi has reported the event being handled. */
  update(): void {
    if (this.#pending) return;
    this.#pending = true;
    this.#options.later(() => {
      this.#pending = false;
      this.#apply(false);
    }, 0);
  }

  #apply(release: boolean): void {
    if (this.#dialogs > 0 || this.#board.orchestratorState() !== "idle") return;
    const busy = this.busy();
    if (busy === this.#reported) return;
    if (!busy && !release) {
      if (this.#releasing) return;
      this.#releasing = true;
      this.#options.later(() => {
        this.#releasing = false;
        this.#apply(true);
      }, RESTING_DELAY_MS);
      return;
    }
    this.#reported = busy;
    const state = busy ? "working" : this.#resting;
    const message = state === "idle" ? undefined : this.#options.sessionName();
    this.#options.write(formatProgramStatus({ state, message }));
  }
}

/** Whether pi in this context draws to a terminal that may read OSC 7501. */
function reportsToTerminal(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui" && process.stdout.isTTY === true && process.env.PI_PROGRAM_STATUS !== "0";
}

/** Wires the status to the orchestrator's session events and the board. */
export function registerBackgroundWorkStatus(pi: ExtensionAPI, board: WorkerBoardView): void {
  let sessionName: () => string | undefined = () => undefined;
  let enabled = false;
  let unsubscribe: (() => void) | undefined;
  const status = new BackgroundWorkStatus(board, {
    write: (sequence) => { if (enabled) process.stdout.write(sequence); },
    later: (run, ms) => { setTimeout(run, ms); },
    sessionName: () => { try { return sessionName(); } catch { return undefined; } },
  });
  pi.on("session_start", (_event, ctx) => {
    if (isWorkerSession(ctx)) return;
    enabled = reportsToTerminal(ctx);
    sessionName = () => ctx.sessionManager.getSessionName();
    // The board outlives a reload of this extension; only the current copy listens.
    unsubscribe?.();
    unsubscribe = board.subscribe(() => status.update());
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (isWorkerSession(ctx)) return;
    enabled = false;
    unsubscribe?.();
    unsubscribe = undefined;
  });
  pi.on("agent_start", (_event, ctx) => { if (!isWorkerSession(ctx)) status.started(); });
  pi.on("agent_settled", (event, ctx) => { if (!isWorkerSession(ctx)) status.settled(event.aborted); });
  pi.on("ui_prompt_start", (_event, ctx) => { if (!isWorkerSession(ctx)) status.dialogOpened(); });
  pi.on("ui_prompt_end", (_event, ctx) => { if (!isWorkerSession(ctx)) status.dialogClosed(); });
}
