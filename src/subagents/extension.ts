import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { ScrollViewScrollbar } from "@earendil-works/pi-tui";
import { banListsFromSettings, personalAgentDir, readSettingsFile, subagentBanListEntry } from "../policy/ban-lists.ts";
import { THINKING_LEVELS, splitKnownThinkingSuffix, type ThinkingLevel } from "../models/model-info.ts";
import { agentDefinitionDirs, agentDefinitionListing, loadAgentDefinitions, resolveAgent } from "./agent-definitions.ts";
import { callingDelegation } from "./nested-delegation.ts";
import { BackgroundCalls, type CompletionNotice, type ItemOutcome } from "./background.ts";
import { registerSubagentsMessageTool } from "./message.ts";
import { renderSubagentsCall, renderSubagentsResult, shortTask } from "./render.ts";
import { forkSession } from "./fork-session.ts";
import { prepareResume, savedWorkerIdentity, saveWorkerOutcome } from "./resume.ts";
import { UNANSWERED_QUESTION, workerReports, type WorkerReports } from "./report.ts";
import type { CheckInOutcome } from "./check-in.ts";
export { UNANSWERED_QUESTION };
import { missingSectionsNote } from "./result-format.ts";
import { DEFAULT_WORKER_LIMIT, loadSubagentsSettings, WORKER_LIMIT_CEILING } from "./settings.ts";
import { workerSlotsFor, registerWorkerSlot, withoutWorkerSlot, forgetWorkerSlots, type ReleaseSlot } from "./worker-slots.ts";
import { registerSubagentsStatusTool } from "./status.ts";
import { runWorker, SUBAGENTS_TOOL, type WorkerResult, type WorkerSetup } from "./worker.ts";
import { workerBoard, type BoardWorker, type WorkerModelSetup, type WorkerSession } from "./worker-board.ts";
import { agentLabel, startWorkerWidget, type WorkerWidget } from "./worker-widget.ts";
import { worktreeOf } from "./worktree.ts";
import { findWorker, pickWorker, workerListing } from "./worker-picker.ts";
import { openTranscript, type TranscriptViewExit } from "./transcript-view.ts";
import { UserSteering, userSteeringNote, type UserSteer, type WorkerSteering } from "./user-steering.ts";
import { isWorkerSession, rootSessionOf, workerStopSignal } from "./worker-sessions.ts";
import { isOrchestratorSession } from "./orchestrator-session.ts";
import { addOrchestratorProtocol, handlingLine, keepOrchestratorProtocol } from "./orchestrator-protocol.ts";
import { onHandlingDecision } from "../routing/effort-decisions.ts";
import { registerCommitGate } from "./commit-gate.ts";
import { registerExplorationNudge } from "./exploration-nudge.ts";
import { registerSubagentsVerdictTool } from "./verdict.ts";
import { registerGateLevel } from "./gate-level.ts";
import { registerWorkerLimit } from "./worker-limit.ts";
import { reviewerPrompt, reviewTarget, servedOnRung, type ReviewTarget } from "./review.ts";
import { retrySetup, startRetry, type RetrySetup, type StartedRetry } from "./retry.ts";
import { delegationRouting, gateAction, hasQualityGate, recordGateRequirement, type GateLevel } from "./quality-gate.ts";
import { readRoutingRecords, type RoutingRecord } from "../routing/decision-record.ts";
import { stateDir } from "../router/extension.ts";
import { readUsageObservations, usageObservationsPath } from "../router/usage-observations.ts";
import { usageLine } from "./usage-line.ts";
import { registerBackgroundWorkStatus } from "./program-status.ts";

// The subagents extension (ADR 0007): a third pi extension, separate from the
// router and the guard, with a `subagents` tool. Each call starts a worker in
// this pi process, normally on the auto model `orchestrator/auto`, and the
// router extension routes it. A call takes up to the worker limit's tasks, and
// every worker waits for one of the worker limit's slots (worker-slots.ts). A task may name an
// agent definition, which gives the worker its instructions and narrows its
// tools. A routed worker of the orchestrator's gets `subagents` unless that
// list leaves it out, and delegates one level deeper, in the foreground or the
// background, with routed or forked items (nested-delegation.ts, ADR 0016).
// Its slot is given up while it waits for its own workers, and its run waits
// for its background workers before it ends. While the call runs, partial updates show each item
// queued, running with its worker's current tool, or finished (render.ts
// draws them). Every worker is also on the worker board (worker-board.ts),
// from the moment its item is queued, for the live worker view; the
// orchestrator's session shows the active ones below the editor (worker-widget.ts).
// A worker that edits leaves an edit record (editing.ts), its Result asks for
// a verdict, and the orchestrator records one with subagents_verdict (verdict.ts).
// An item with `review` starts an independent reviewer for a finished editing
// delegation (review.ts), which one whose gate action is a reviewer needs
// before its verdict (quality-gate.ts, at the gate level of gate-level.ts).
// An item with `retry` retries a delegation whose changes were requested on
// the effort ladder's next rung (retry.ts).

type ToolParameters = Parameters<ExtensionAPI["registerTool"]>[0]["parameters"];

/** Plain JSON Schema: pi validates a schema without TypeBox's marker as it is
 *  (pi-ai's validateToolArguments), and TypeBox does not resolve from here. */
const parameters = (maxItems: number) => ({
  type: "object",
  properties: {
    items: { type: "array", minItems: 1, maxItems, items: {
      type: "object", properties: {
        task: { type: "string", description: "The whole task for an ordinary worker. Forks also see the current branch." },
        agent: { type: "string", description: "Optional: the name of an agent definition the worker follows." },
        label: { type: "string", description: "Optional short label saying what this delegation is for, such as research: budget code." },
        fork: { type: "boolean", description: "Copy the calling session's current branch and run on its rung, without routing." },
        resume: { type: "string", description: "Continue a finished delegation by id, in its saved session and on its original pin." },
        review: { type: "string", description: "Start an independent reviewer of a finished editing delegation, by its id; `task` says what to check." },
        retry: { type: "string", description: "Retry a delegation whose latest verdict is request_changes, by its id, on the effort ladder's next rung; `task` is your feedback." },
      }, required: ["task"], additionalProperties: false,
    } },
    background: { type: "boolean", description: "Optional: the orchestrator's calls run in the background by default, returning at once with the call id and delegation ids; " +
      "each worker's result follows in its own notice as soon as it finishes, and the last one says the call finished. Set `background: false` only for a short, bounded task " +
      "whose result your next step needs: the call then waits for every item. Workers may also choose background: true; their run waits for their children before ending." },
  },
  required: ["items"],
  additionalProperties: false,
}) as unknown as ToolParameters;

/** A worker's final text longer than this is cut; its session file keeps the whole text. */
export const MAX_TEXT_BYTES = 50 * 1024;

/** `text`, or its first 50 KB and a pointer to the session file. */
export function cutText(text: string, sessionFile: string | undefined): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_BYTES) return text;
  // A character split at the cut decodes as U+FFFD; drop it.
  const kept = Buffer.from(text, "utf8").subarray(0, MAX_TEXT_BYTES).toString("utf8").replace(/�+$/, "");
  const where = sessionFile === undefined ? "The full text was not saved." : `The full text is in the worker's session file: ${sessionFile}`;
  return `${kept}\n\n[Cut at 50 KB. ${where}]`;
}

/** One call item: its task and, optionally, the agent definition it names. */
interface SubagentItem {
  readonly task: string;
  readonly agent?: string;
  readonly label?: string;
  readonly fork?: boolean;
  readonly resume?: string;
  /** The delegation a reviewer reviews. */
  readonly review?: string;
  /** The failed delegation a retry climbs from. */
  readonly retry?: string;
}

/** An item's own fields, without anything else the call's arguments carry. */
function itemFields({ task, agent, label, fork, resume, review, retry }: SubagentItem): SubagentItem {
  return { task, ...(agent === undefined ? {} : { agent }), ...(label === undefined ? {} : { label }), ...(fork === true ? { fork: true } : {}),
    ...(resume === undefined ? {} : { resume }), ...(review === undefined ? {} : { review }), ...(retry === undefined ? {} : { retry }) };
}

/** The model an unrouted worker used, and whether its exception to the
 *  subagent ban list let it run. Absent for a routed worker. */
interface WorkerModelDetails {
  /** The live board snapshot used by the tool renderer, not a tool argument. */
  readonly boardWorker?: BoardWorker;
  readonly model?: string;
  readonly banListException?: boolean;
  readonly fork?: boolean;
}

/** A started retry's climb, as its Result's note says it. */
interface RetryDetails {
  readonly climb?: string;
}

/** What the user sent a background worker from its transcript view (user-steering.ts). */
interface UserSteeringDetails {
  readonly userSteering?: readonly UserSteer[];
}

/** An item's result. Only a started worker has a session id: an item whose
 *  agent is unknown fails before a worker starts, and an item still queued at
 *  abort is not started. */
export type SubagentResult = WorkerModelDetails & RetryDetails & UserSteeringDetails & (
  | (SubagentItem & WorkerResult)
  | (SubagentItem & {
    readonly status: "failed";
    readonly sessionId?: never;
    readonly sessionFile?: never;
    readonly missingSections?: never;
    readonly edited?: never;
    readonly finalText: "";
    readonly error: string;
  })
  | (SubagentItem & {
    readonly status: "not-started";
    readonly sessionId?: never;
    readonly sessionFile?: never;
    readonly missingSections?: never;
    readonly edited?: never;
    readonly finalText: "";
    readonly error?: never;
  }));

/** The tool result's `details`. */
export interface SubagentsDetails {
  readonly results: readonly SubagentResult[];
}

/** An item while its call runs: queued, running (with the tool its worker is
 *  in, if any), or finished with its result. */
export type SubagentProgress =
  | (SubagentItem & WorkerModelDetails & { readonly status: "queued" })
  | (SubagentItem & WorkerModelDetails & { readonly status: "running"; readonly tool?: string })
  | SubagentResult;

/** A partial result's `details`, sent through `onUpdate` while the call runs.
 *  The final `details` is a `SubagentsDetails`, which is one of these too. */
export interface SubagentsProgressDetails {
  readonly results: readonly SubagentProgress[];
}

/** The line that asks the orchestrator for a verdict on an editing delegation (ADR 0010). */
const EDITED_NOTE = "This delegation edited. Judge its Result, then record a verdict with subagents_verdict.";

/** The note an editing delegation's Result gets at the gate level `level`,
 *  by its gate action (quality-gate.ts): EDITED_NOTE for a spot check, and
 *  also when the records cannot be read. */
function editedNote(id: string, level: GateLevel): string {
  let records: RoutingRecord[];
  try { records = readRoutingRecords(join(stateDir(), "routing")); } catch { return EDITED_NOTE; }
  const { tier } = delegationRouting(records, id);
  switch (gateAction(tier, level)) {
    case "none": return `This delegation edited. At the ${level} gate level a ${tier} delegation needs no verdict: it is ungated. ` +
      "You may still judge its Result and record a verdict with subagents_verdict.";
    case "spot-check": return EDITED_NOTE;
    case "reviewer": return `This delegation edited and is ${tier ?? "without a tier, so it is gated as elevated"}: at the ${level} gate level it needs an independent reviewer. ` +
      `Start one with a subagents item whose review is ${id}, judge the reviewer's Result, then record a verdict with subagents_verdict naming it as reviewer.`;
  }
}

/** The line a Result gets when its worker's run ended at a check-in (check-in.ts). */
function checkInNote(outcome: CheckInOutcome, id: string): string {
  return outcome === "accepted" ? "Its work was accepted at a check-in: this Result is as it stood."
    : `It ended at a check-in: this Result is partial. To go on, resume ${id} with a subagents item whose resume is that id.`;
}

/** One item's text in the tool result, at the gate level `level`. `forOrchestrator` is false in a
 *  worker's own call, whose workers' edits count for the worker's delegation. At off there is no
 *  quality gate, so an editing delegation's Result gets no gate line. */
function resultText(result: SubagentResult, forOrchestrator: boolean, level: GateLevel): string {
  if (result.status === "not-started") return `Worker not started: ${result.task}`;
  if (result.sessionId === undefined) return `No worker started: ${result.error}`;
  const outcome = result.status === "completed" ? "completed." : `${result.status}${result.error ? `: ${result.error}` : "."}`;
  return [
    `Worker ${result.sessionId} ${outcome}`,
    `Session file: ${result.sessionFile ?? "none, the session was not saved"}`,
    ...(result.climb === undefined ? [] : [result.climb]),
    ...(result.checkIn === undefined ? [] : [checkInNote(result.checkIn, result.sessionId)]),
    ...(result.edited && forOrchestrator && hasQualityGate(level) ? [editedNote(result.sessionId, level)] : []),
    "",
    result.finalText,
    // The runtime's Result check (ADR 0010) annotates and never rejects.
    ...(result.missingSections === undefined ? [] : ["", missingSectionsNote(result.missingSections)]),
    ...(result.userSteering === undefined || result.userSteering.length === 0 ? [] : ["", userSteeringNote(result.userSteering)]),
  ].join("\n");
}

/** The background call's result `details`: its call id and each item's delegation id, in item order. */
export interface SubagentsBackgroundDetails {
  readonly callId: string;
  readonly delegationIds: readonly string[];
}

/** The custom message type of a background call's notices: one per finished worker, the last one also saying the call finished. */
export const COMPLETION_NOTICE = "subagents-completion";

/** The custom message type that reminds a delegating worker of a child's unanswered question (ADR 0016). */
export const QUESTION_REMINDER = "subagents-question-reminder";


const questionReminder = (ids: readonly string[]) => ids.map((id) => `Worker ${id} still waits for the answer to its question. ` +
  `Answer it with subagents_message and the id ${id}. If you end your turn again without answering, it goes on without an answer.`).join("\n\n");

/** A preserved agent definition model as the worker board shows it. */
function preservedModel(named: NonNullable<WorkerSetup["namedModel"]>): WorkerModelSetup {
  return { kind: "preserved", model: named.model, ...(named.effort === undefined ? {} : { effort: named.effort }) };
}

/** The subagent ban list from personal settings; a project may not change it (ADR 0002). */
function personalSubagentBanList(agentDir: string): readonly string[] {
  return banListsFromSettings(readSettingsFile(join(agentDir, "settings.json")) ?? {}).banLists.subagentBanList;
}

export interface SubagentsDependencies {
  /** Extensions each worker loads besides the installed ones. */
  readonly workerExtensions: readonly InlineExtension[];
  /** The clock the usage line reads limits against. */
  readonly now: () => Date;
}

/** The tool's description at the worker limit `limit`. */
const description = (limit: number) => `Hand 1 to ${limit} tasks to workers. At most ${limit} workers run at once across this session, ` +
  "foreground and background calls together (orchestrator.subagents.workerLimit); the rest queue until a worker finishes, and are never refused. " +
  "The orchestrator's calls run in the background by default: the call returns at once with its call id and delegation ids, " +
  "and each worker's result follows in its own notice as soon as that worker finishes; the last item's notice also says the call finished. " +
  "Keep the default for exploration, coding, reviews and work of uncertain length, and check on or steer workers meanwhile. " +
  "Set `background: false` only for a short, bounded task whose result your next step needs: the call then waits for every item, " +
  "returns the results in item order, and abort stops running workers and leaves queued workers not started. " +
  "A routed worker may delegate one level deeper, foreground by default or in the background. Its background children finish before its run ends. " +
  "A nested worker and a forked worker cannot delegate. An ordinary worker sees only its task text, so include known paths, facts and project rules; keep a short request short instead of expanding it into a long step list. " +
  "Every unrestricted routed worker gets subagents by default; an agent definition's `tools:` list can remove it. " +
  "An item's `agent` is optional: it names an agent definition, whose instructions the worker follows and whose tools list narrows the worker's tools. " +
  "An optional short `label` says what the delegation is for in the worker list. " +
  "An unknown agent fails that item without starting its worker. " +
  "Set `fork: true` to copy the calling session's branch before this call and run on its rung and effort, without routing. " +
  "Use `resume` with `task` (without `agent`) to continue a finished saved worker on its original pin. " +
  "Use `review` with a finished editing delegation's id and a `task` saying what to check to start an independent reviewer: it is routed at that delegation's tier or higher, " +
  "elevated for one without a tier, and never on its rung, and it gets the delegation's task, Result and changed files. " +
  "`review` excludes `fork` and `resume`; an `agent` gives the reviewer instructions and tools, but its model is ignored. " +
  "Use `retry` with the id of a delegation whose latest verdict is request_changes and your feedback as `task` to retry it as a new delegation " +
  "on the effort ladder's next rung, with its original task and agent definition; a task climbs at most twice. `retry` excludes `agent`, `fork`, `resume` and `review`.";

/** pi's fullscreenScrollbar setting, as pi's chat viewport takes it: always or hidden, else auto. */
function fullscreenScrollbar(pi: Pick<ExtensionAPI, "getSettings">): ScrollViewScrollbar {
  const mode = pi.getSettings().fullscreenScrollbar;
  return mode === "always" || mode === "hidden" ? mode : "auto";
}

/** Opens `workerId`'s transcript with no header or bar options: the
 *  transcript view's own defaults (vo0z's fuller header and orchestrator bar)
 *  apply, so every opener (the picker, a direct jump, alt+a) gets them alike.
 *  `steering` lets the user message a running background worker from it.
 *  `scrollbar` is read when the view opens. That is enough: the view holds the
 *  editor, so pi's settings cannot change under it. */
function openWorker(ctx: Pick<ExtensionContext, "ui">, workerId: string, steering: WorkerSteering, scrollbar: ScrollViewScrollbar): Promise<TranscriptViewExit> {
  return openTranscript(ctx.ui, workerBoard(), workerId, { steering, scrollbar });
}

export function createSubagentsExtension(overrides: Partial<SubagentsDependencies> = {}) {
  const deps: SubagentsDependencies = { workerExtensions: [], now: () => new Date(), ...overrides };
  return function subagents(pi: ExtensionAPI): void {
    // Each warning is shown once per orchestrator session.
    const warned = new Set<string>();
    const warnOnce = (ctx: ExtensionContext, warning: string) => {
      const key = `${ctx.sessionManager.getSessionId()}\n${warning}`;
      if (warned.has(key)) return;
      warned.add(key);
      if (ctx.hasUI && ctx.ui) ctx.ui.notify(warning, "warning");
      else process.stderr.write(`${warning}\n`);
    };
    const logged = new Set<string>();
    const logOnce = (line: string) => {
      if (logged.has(line)) return;
      logged.add(line);
      process.stderr.write(`pi-orchestrator subagents: ${line}\n`);
    };
    // The gate level in force, and `/pi-orchestrator gate` to set it for the session (gate-level.ts).
    const gateLevels = registerGateLevel(pi, logOnce);
    // The worker limit in force, and `/pi-orchestrator workers` to set it for the session (worker-limit.ts).
    const workerLimits = registerWorkerLimit(pi, logOnce);
    const sendNotice = ({ text, details }: CompletionNotice, startTurn: boolean) => pi.sendMessage(
      { customType: COMPLETION_NOTICE, content: text, display: true, details },
      startTurn ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false },
    );
    // pi checks a run's follow-up queue for the last time after agent_end (after
    // any agent_before_settle handlers), but counts the run as streaming until
    // agent_settled; only a follow-up queued after that last check is never read
    // (bean 5sqy). No event marks the check, so a notice that would start a turn
    // anywhere from agent_end to agent_settled is held, and handed over when pi
    // takes it again: at agent_settled pi runs it as a new turn, at the
    // agent_start of a continued run it follows that run, and session shutdown
    // records it without a turn.
    let settling = false;
    const held: CompletionNotice[] = [];
    const sendHeld = (startTurn: boolean) => {
      settling = false;
      for (const notice of held.splice(0)) sendNotice(notice, startTurn);
    };
    /** The worker limit at session start; a settings failure keeps the default and is logged once, and the tool call reports it. */
    const sessionWorkerLimit = (cwd: string): number => {
      try {
        const loaded = loadSubagentsSettings(personalAgentDir(), cwd);
        for (const warning of loaded.warnings) logOnce(warning);
        return loaded.settings.workerLimit;
      } catch (error) {
        logOnce(`could not read settings at session start: ${String(error).split(/\r?\n/, 1)[0]}; ` +
          `the tool's schema uses the default worker limit of ${DEFAULT_WORKER_LIMIT}`);
        return DEFAULT_WORKER_LIMIT;
      }
    };
    const backgroundCalls = new BackgroundCalls((notice, startTurn) => {
      if (startTurn && settling) held.push(notice);
      else sendNotice(notice, startTurn);
    });
    // The user's messages to background workers from the transcript view, which the orchestrator is told of (user-steering.ts).
    const userSteering = new UserSteering(pi, backgroundCalls, workerBoard());
    pi.on("agent_end", () => { settling = true; });
    pi.on("agent_start", () => sendHeld(true));
    pi.on("agent_before_settle", async (_event, ctx) => {
      if (!isWorkerSession(ctx)) return;
      // A worker is still streaming here. Deliver child notices as follow-ups
      // before the SDK lets its prompt return and shuts down its extensions.
      sendHeld(true);
      if (backgroundCalls.snapshots().length === 0) return;
      // A child's question the worker left unanswered: a reminder first, which
      // starts another turn; the next time, a fallback answer, so the child goes on.
      const remind = backgroundCalls.remindOrAnswerQuestions(UNANSWERED_QUESTION);
      if (remind.length > 0) {
        pi.sendMessage({ customType: QUESTION_REMINDER, content: questionReminder(remind), display: true }, { triggerTurn: true, deliverAs: "steer" });
        return;
      }
      // pi has cleared the run's signal by now (ctx.signal is undefined), so the
      // wait listens to the worker's own stop signal: a stop, an abort of its call
      // or the orchestrator's session end stops its children too.
      const sessionId = ctx.sessionManager.getSessionId();
      const stop = workerStopSignal(sessionId);
      await withoutWorkerSlot(sessionId, stop, () => backgroundCalls.whenIdleOrQuestion(stop));
    });
    pi.on("agent_settled", () => sendHeld(true));
    // The orchestrator and its workers share slots for every call (worker-slots.ts).
    // The schema's maxItems is the worker limit read at session start, or set for the session since; before one starts, the ceiling.
    const registerSubagentsTool = (toolDescription: string, maxItems: number) => pi.registerTool({
      name: SUBAGENTS_TOOL,
      label: "Subagents",
      description: toolDescription,
      parameters: parameters(maxItems),
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const { items, background: requested } = params as { items: SubagentItem[]; background?: boolean };
        // pi holds the model to the schema's maxItems; the call itself takes up to the ceiling, since the limit is read again
        // below and items past it queue.
        if (!Array.isArray(items) || items.length < 1 || items.length > WORKER_LIMIT_CEILING) {
          throw new Error(`subagents requires 1 to ${WORKER_LIMIT_CEILING} items per call`);
        }
        const parentDelegationId = callingDelegation(ctx);
        // The orchestrator's calls default to background; a worker chooses foreground unless it asks for background.
        const background = requested === undefined ? isOrchestratorSession(ctx) : requested === true;
        const agentDir = personalAgentDir();
        const { settings, allowProjectOverrides, ignoredProjectKeys, warnings } = loadSubagentsSettings(agentDir, ctx.cwd);
        for (const key of ignoredProjectKeys) logOnce(`ignored project settings key ${key}`);
        for (const warning of warnings) logOnce(warning);
        // The session limit applies to every descendant. A caller yields its slot when it waits for children.
        const rootSessionId = rootSessionOf(ctx.sessionManager.getSessionId()) ?? ctx.sessionManager.getSessionId();
        const workerLimit = workerLimits.session(ctx) ?? settings.workerLimit;
        const slots = workerSlotsFor(rootSessionId, workerLimit, parentDelegationId === undefined);
        const modelSettings = { ...settings.agentDefinitionModel, banned: personalSubagentBanList(agentDir) };
        if (modelSettings.use === "route" && modelSettings.allowBanned) {
          warnOnce(ctx, "pi-orchestrator subagents: agentDefinitionModel.allowBanned has no effect under route mode");
        }
        const definitionDirs = agentDefinitionDirs(agentDir, ctx.cwd);
        const definitions = loadAgentDefinitions(definitionDirs);
        const orchestratorTools = pi.getActiveTools();
        // MCP tools codemode or tool_search reach without pi declaring them; a test's fake pi may have no getAllTools.
        const undeclaredTools = typeof pi.getAllTools === "function"
          ? pi.getAllTools().filter((info) => info.exposure === "codemode" || info.exposure === "deferred").map((info) => info.name) : [];
        // Workers see the project as trusted or not as the orchestrator does: an untrusted project's .pi/mcp.json starts no server.
        const projectTrusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : undefined;
        const workerTrust = projectTrusted === undefined ? {} : { projectTrusted };
        const results: SubagentResult[] = new Array(items.length);
        // Snapshot every fork before the queue runs: a later model switch or
        // parent turn cannot change a queued fork's pin or branch.
        // A background call's delegation ids are chosen now, so a fork's copied session can carry its id.
        // A resume item's delegation id is the one it resumes.
        const delegationIds = background ? items.map((item) => item.resume ?? randomUUID()) : undefined;
        const forks = items.map((item, index) => {
          if (item.fork !== true || item.resume !== undefined || item.review !== undefined || item.retry !== undefined ||
            !resolveAgent(item.agent, definitions, orchestratorTools).ok) return undefined;
          try {
            if (!ctx.model) throw new Error("the session has no model to fork");
            // A worker's fork runs where the calling worker runs: on its served rung, or on its preserved agent model.
            const parentModel = parentDelegationId === undefined ? undefined : workerBoard().byDelegation(parentDelegationId)?.model;
            const rung = parentModel?.kind === "routed" ? parentModel.rungs.at(-1)
              : parentModel?.kind === "preserved" ? { model: parentModel.model, effort: parentModel.effort ?? ctx.thinkingLevel ?? "off" } : undefined;
            if (parentDelegationId !== undefined && rung === undefined) throw new Error("the calling worker has no served rung or preserved model to fork");
            const model = rung?.model ?? `${ctx.model.provider}/${ctx.model.id}`;
            const effort = (rung?.effort ?? ctx.thinkingLevel ?? "off") as ThinkingLevel;
            const { sessionManager, forkPoint } = forkSession(ctx, toolCallId, delegationIds?.[index]);
            const banned = subagentBanListEntry(model, { subagentBanList: modelSettings.banned, sessionBanList: [] });
            return { sessionManager, model, effort, parentSession: ctx.sessionManager.getSessionId(), forkPoint,
              banListException: banned !== undefined } as const;
          } catch (error) { return { error: error instanceof Error ? error.message : String(error) } as const; }
        });
        // A retry's task and agent come from the failed attempt, and the board shows them from the start.
        const retrySetups = items.map((item): RetrySetup | Error | undefined => {
          if (item.retry === undefined) return undefined;
          try { return retrySetup(ctx, item.retry, item.task, readRoutingRecords(join(stateDir(), "routing"))); }
          catch (error) { return error instanceof Error ? error : new Error(String(error)); }
        });
        const progress: SubagentProgress[] = items.map((item, index) => ({ ...itemFields(item),
          ...(forks[index]?.model === undefined ? {} : { model: forks[index].model,
            ...(forks[index].banListException ? { banListException: true } : {}) }), status: "queued" }));
        const sendProgress = () => {
          const done = progress.filter((item) => item.status !== "queued" && item.status !== "running").length;
          const update: SubagentsProgressDetails = { results: progress.map((item, index) => ({ ...item, boardWorker: board.worker(feeds[index]!.id) })) };
          // A background call has returned, so its progress has no tool result to update.
          if (!background) onUpdate?.({ content: [{ type: "text", text: `${done}/${items.length} workers done` }], details: update });
        };
        const board = workerBoard();
        /** A delegation's label: on the board, else saved with its outcome. */
        const delegationLabel = (id: string) => board.byDelegation(id)?.label ??
          savedWorkerIdentity(id, { cwd: ctx.cwd, orchestratorSession: ctx.sessionManager })?.label;
        // The routing decision is persisted before the served rung reaches the board.
        // Resumes also learn their tier from the earlier delegation's record.
        const unsubscribeTier = board.subscribe((worker) => {
          if (worker?.delegationId === undefined || worker.tier !== undefined || worker.model.kind !== "routed") return;
          try {
            const { tier } = delegationRouting(readRoutingRecords(join(stateDir(), "routing")), worker.delegationId);
            if (tier !== undefined) board.setTier(worker.delegationId, tier);
          } catch { /* Routing may not have made a decision yet. */ }
        });
        // Each item can be stopped alone from the transcript view (x), foreground,
        // background or nested; a nested worker's stop leaves its parent running.
        const itemStops = items.map(() => new AbortController());
        const feeds = items.map(({ task: itemTask, agent: itemAgent, label, resume, review }, index) => {
          const fork = forks[index];
          const delegationId = delegationIds?.[index] ?? resume;
          const retried = retrySetups[index] instanceof Error ? undefined : retrySetups[index];
          const saved = resume === undefined ? undefined : savedWorkerIdentity(resume, { cwd: ctx.cwd, orchestratorSession: ctx.sessionManager });
          const task = retried?.task ?? itemTask, agent = itemAgent ?? retried?.agent ?? saved?.agent;
          const reviewedId = review ?? saved?.review?.delegationId;
          // A retry keeps the failed attempt's label; a reviewer without its own takes the reviewed delegation's.
          const displayLabel = label ?? retried?.label ?? saved?.label ?? (reviewedId === undefined ? undefined : delegationLabel(reviewedId));
          const worktree = worktreeOf(ctx.cwd);
          return board.add({ callId: toolCallId, background, task, ...(worktree === undefined ? {} : { worktree }), ...(agent === undefined ? {} : { agent }), ...(displayLabel === undefined ? {} : { label: displayLabel }),
            ...(reviewedId === undefined ? {} : { review: reviewedId }),
            ...(delegationId === undefined ? {} : { delegationId }), ...(parentDelegationId === undefined ? {} : { parentDelegationId }),
            model: fork?.model === undefined ? { kind: "routed" } : { kind: "fork", model: fork.model, effort: fork.effort } },
          { stop: () => stopItem(index) });
        });
        /** An item that never got a worker: its result, with a copied fork session removed. */
        const notStarted = (index: number): SubagentResult => {
          const file = forks[index]?.sessionManager?.getSessionFile();
          if (file !== undefined) rmSync(file, { force: true });
          return { ...itemFields(items[index]!), status: "not-started", finalText: "" };
        };
        /** Item i's outcome, once it has finished: its result with its run's user steering, and its text. Only a background
         *  worker takes the user's messages, and only while it runs: its user steering is complete once it finished. */
        const outcome = (index: number): ItemOutcome => {
          const steers = userSteering.steers(feeds[index]!.id);
          if (steers.length > 0) results[index] = { ...results[index]!, userSteering: steers };
          const result = results[index]!;
          return { text: resultText(result, parentDelegationId === undefined, gateLevels.inForce(ctx).level),
            result: { ...result, boardWorker: board.worker(feeds[index]!.id) } };
        };
        const showProgress = (index: number, state: SubagentProgress) => {
          progress[index] = state;
          if (state.status !== "queued" && state.status !== "running") {
            feeds[index]!.ended({ state: state.status === "not-started" ? "aborted" : state.status,
              ...(state.sessionFile === undefined ? {} : { sessionFile: state.sessionFile }), ...(state.error === undefined ? {} : { error: state.error }) });
          }
          sendProgress();
          // A background item's result is delivered as soon as it has finished (background.ts).
          if (backgroundCall !== undefined && state.status !== "queued" && state.status !== "running" && results[index] === state) {
            backgroundCall.itemFinished(index, outcome(index));
          }
        };
        sendProgress();
        // A background call's workers stop on its own signals, not on the tool's.
        const backgroundCall = background ? backgroundCalls.start({ callId: toolCallId, progress, delegationIds: delegationIds! }) : undefined;
        const callSignal = backgroundCall ? backgroundCall.callSignal : signal;
        const itemSignals = items.map((_, index) => {
          const outer = backgroundCall?.itemSignals[index] ?? callSignal;
          return outer === undefined ? itemStops[index]!.signal : AbortSignal.any([outer, itemStops[index]!.signal]);
        });
        function stopItem(index: number): void {
          itemStops[index]!.abort();
          // A queued item ends at once, not when the queue reaches it.
          if (progress[index]?.status === "queued" && results[index] === undefined) {
            results[index] = notStarted(index);
            showProgress(index, results[index]);
          }
        }
        // Only a background call's workers may ask a question (ADR 0008).
        const checkInSettings = settings.checkIn === false ? undefined : settings.checkIn;
        const callReports = workerReports(pi, ctx, backgroundCall === undefined ? undefined : backgroundCalls, checkInSettings);
        const { question, checkIn } = callReports;
        const checkInSetup = checkInSettings === undefined ? {} : { checkIn: { settings: checkInSettings, now: () => deps.now().getTime() } };
        // Each item's worker slot while it holds one (runSlot below).
        const heldSlots: (ReleaseSlot | undefined)[] = new Array(items.length);
        const slotRegistrations: ((() => void) | undefined)[] = new Array(items.length);
        const onWorkerSession = (index: number) => (session: WorkerSession) => {
          feeds[index]!.session(session);
          if (heldSlots[index] !== undefined) slotRegistrations[index] = registerWorkerSlot(session.sessionId, slots, heldSlots[index]);
        };
        const giveUpSlot = (index: number) => {
          if (slotRegistrations[index] !== undefined) slotRegistrations[index]!();
          else heldSlots[index]?.();
          slotRegistrations[index] = undefined;
          heldSlots[index] = undefined;
        };
        // The board shows a background worker as asking while its question waits. An asking worker gives up its slot, as
        // its answer only comes after the orchestrator's turn, which a foreground call waiting for a slot would hold. Once
        // answered, it queues for a slot again before it goes on; stopped meanwhile, it holds none and ends. The slot goes
        // through the worker's lease (worker-slots.ts), which stays registered: a later wait of the worker's own, or one
        // running in parallel with the question, gives up and takes back the same slot.
        const waitWithoutSlot = async <T,>(delegationId: string, questionSignal: AbortSignal | undefined, ask: () => Promise<T>): Promise<T> => {
          const index = backgroundCall?.delegationIds.indexOf(delegationId) ?? -1;
          const itemSignal = index < 0 ? undefined : itemSignals[index];
          const signal = itemSignal === undefined ? questionSignal : questionSignal === undefined ? itemSignal : AbortSignal.any([itemSignal, questionSignal]);
          board.asking(delegationId, true);
          const answer = await withoutWorkerSlot(delegationId, signal, async () => {
            try { return await ask(); } finally { board.asking(delegationId, false); }
          });
          if (signal?.aborted) throw new Error("the worker was stopped while it waited for a worker slot");
          return answer;
        };
        // A check-in waits as a question does; a stop decision stops the item as `/subagents stop` does.
        const reports: WorkerReports = question === undefined ? callReports : { ...callReports,
          question: (delegationId, text, questionSignal) => waitWithoutSlot(delegationId, questionSignal, () => question(delegationId, text, questionSignal)),
          ...(checkIn === undefined ? {} : { async checkIn(delegationId: string, text: string, questionSignal: AbortSignal | undefined) {
            const answer = await waitWithoutSlot(delegationId, questionSignal, () => checkIn(delegationId, text, questionSignal));
            const index = backgroundCall?.delegationIds.indexOf(delegationId) ?? -1;
            if (answer.decision === "stop" && index >= 0) stopItem(index);
            return answer;
          } }) };
        // An editing run's gate requirement, at the gate level in force as it ends (quality-gate.ts). A worker's
        // own call leaves it to the delegation its workers' edits count for.
        const recordRequirement = (worker: WorkerResult) => {
          if (worker.edited !== true || parentDelegationId !== undefined) return;
          try { recordGateRequirement(join(stateDir(), "routing"), worker.sessionId, gateLevels.inForce(ctx).level); }
          catch (error) { logOnce(`could not record delegation ${worker.sessionId}'s gate requirement: ${error instanceof Error ? error.message : String(error)}`); }
        };
        // One item from its checks to its worker's end, holding a worker slot.
        const runItem = async (index: number): Promise<void> => {
          const item = itemFields(items[index]!);
          const { task, agent, fork, resume, review, retry } = item;
          if (retry !== undefined && (agent !== undefined || fork !== undefined || resume !== undefined || review !== undefined)) {
            results[index] = { ...item, status: "failed", finalText: "", error: "retry excludes agent, fork, resume and review" };
            showProgress(index, results[index]);
            return;
          }
          if (resume !== undefined) {
            let releaseResume: (() => void) | undefined;
            try {
              if (agent !== undefined || fork !== undefined || review !== undefined) {
                throw new Error(review === undefined ? "resume excludes agent and fork" : "resume excludes agent, fork and review");
              }
              const prepared = prepareResume(resume, task, { cwd: ctx.cwd, agentDir, orchestratorSession: ctx.sessionManager });
              releaseResume = prepared.release;
              showProgress(index, { ...item, status: "running" });
              feeds[index]!.started(prepared.namedModel ? preservedModel(prepared.namedModel)
                : prepared.fork ? { kind: "fork", ...prepared.pin } : { kind: "routed", pin: prepared.pin });
              // A worker's resume is still one level down: it keeps its parent, so it never gets subagents (ADR 0016).
              const worker = await runWorker({ task, resume: prepared, cwd: ctx.cwd, agentDir, ...workerTrust, orchestratorSession: ctx.sessionManager,
                ...(parentDelegationId === undefined ? {} : { parentDelegationId }),
                signal: itemSignals[index], extensionFactories: deps.workerExtensions, instructions: prepared.instructions, tools: prepared.tools,
                onActivity: backgroundCall?.onActivity[index], reports, ...checkInSetup, onSession: onWorkerSession(index),
                onTool: (tool) => showProgress(index, { ...item, status: "running", ...(tool === undefined ? {} : { tool }) }),
                ...(backgroundCall === undefined ? {} : { onMessageReady: (receive) => backgroundCalls.registerWorker(backgroundCall.delegationIds[index]!, receive) }),
              });
              recordRequirement(worker);
              saveWorkerOutcome(worker.sessionFile, worker.status);
              results[index] = { ...item, ...worker, finalText: cutText(worker.finalText, worker.sessionFile) };
            } catch (error) {
              results[index] = { ...item, status: "failed", finalText: "", error: error instanceof Error ? error.message : String(error) };
            } finally { releaseResume?.(); }
            showProgress(index, results[index]);
            return;
          }
          // A reviewer is always routed, under constraints that keep it off the reviewed delegation's rung (review.ts).
          let target: ReviewTarget | undefined;
          if (review !== undefined) {
            try {
              if (fork !== undefined) throw new Error("review excludes fork");
              if (parentDelegationId !== undefined) throw new Error("only the orchestrator starts reviewers");
              target = reviewTarget(ctx, review, readRoutingRecords(join(stateDir(), "routing")));
            } catch (error) {
              results[index] = { ...item, status: "failed", finalText: "", error: error instanceof Error ? error.message : String(error) };
              showProgress(index, results[index]);
              return;
            }
          }
          // A retry is a new delegation of the orchestrator's, routed onto the ladder's next rung (retry.ts).
          const retrying = retrySetups[index];
          if (retry !== undefined && (parentDelegationId !== undefined || retrying instanceof Error)) {
            const error = parentDelegationId !== undefined ? "only the orchestrator starts retries" : (retrying as Error).message;
            results[index] = { ...item, status: "failed", finalText: "", error };
            showProgress(index, results[index]);
            return;
          }
          const retried = retrying instanceof Error ? undefined : retrying;
          const preparedFork = forks[index];
          if (preparedFork?.error !== undefined) {
            results[index] = { ...item, status: "failed", finalText: "", error: preparedFork.error };
            showProgress(index, results[index]);
            return;
          }
          // Forked and nested workers never delegate (ADR 0016), whatever their definition lists.
          const resolution = resolveAgent(retried?.agent ?? agent, definitions, orchestratorTools, parentDelegationId === undefined && !preparedFork,
            undeclaredTools);
          if (!resolution.ok) {
            results[index] = { ...item, status: "failed", finalText: "", error: resolution.error };
            showProgress(index, results[index]);
            return;
          }
          const definition = resolution.definition;
          if (!preparedFork && modelSettings.use === "route" && definition && (definition.model || definition.thinking)) {
            warnOnce(ctx, "pi-orchestrator subagents: agent definition model and thinking are ignored under route mode");
          }
          let namedModel: NonNullable<WorkerSetup["namedModel"]> | undefined;
          // A worker's own ordinary workers are routed; its fork items use the calling worker's rung.
          if (!preparedFork && target === undefined && retried === undefined && modelSettings.use === "preserve" && definition?.model && parentDelegationId === undefined) {
            const { baseModel, thinkingSuffix } = splitKnownThinkingSuffix(definition.model);
            // The provider ends at the first slash; a model id may hold more.
            const slash = baseModel.indexOf("/");
            if (slash <= 0 || slash === baseModel.length - 1) {
              results[index] = { ...item, status: "failed", finalText: "", error: `agent ${definition.name} must name a provider/model` };
              showProgress(index, results[index]);
              return;
            }
            const banned = subagentBanListEntry(baseModel, { subagentBanList: modelSettings.banned, sessionBanList: [] });
            // The ban-list exception (ADR 0002 follow-up): a project's definition also needs allowProjectOverrides.
            const banListException = banned !== undefined && modelSettings.allowBanned &&
              (dirname(definition.file) === definitionDirs.personal || allowProjectOverrides);
            if (banned && !banListException) {
              results[index] = { ...item, status: "failed", finalText: "", error: `agent ${definition.name} model ${baseModel} is on the subagent ban list (entry '${banned}')` };
              showProgress(index, results[index]);
              return;
            }
            const effort = definition.thinking ?? (thinkingSuffix ? thinkingSuffix.slice(1) : undefined);
            if (effort !== undefined && !THINKING_LEVELS.includes(effort as ThinkingLevel)) {
              results[index] = { ...item, status: "failed", finalText: "", error: `agent ${definition.name} has invalid thinking level ${effort}` };
              showProgress(index, results[index]);
              return;
            }
            namedModel = { model: baseModel, ...(effort === undefined ? {} : { effort: effort as ThinkingLevel }), agent: definition.name, definitionFile: definition.file,
              ...(banListException ? { banListException: true } : {}) };
          }
          const workerModel: WorkerModelDetails = preparedFork ? { fork: true, model: preparedFork.model,
            ...(preparedFork.banListException ? { banListException: true } : {}) } : namedModel === undefined ? {}
            : { model: namedModel.model, ...(namedModel.banListException ? { banListException: true } : {}) };
          // The climb is written just before the worker starts, so an item that never starts makes none.
          let climb: (StartedRetry & { readonly delegationId: string }) | undefined;
          if (retry !== undefined && retried !== undefined) {
            try {
              const delegationId = backgroundCall?.delegationIds[index] ?? randomUUID();
              const recordDir = join(stateDir(), "routing");
              climb = { delegationId, ...startRetry(ctx, retry, retried, { delegationId, recordDir, records: readRoutingRecords(recordDir), at: new Date() }) };
            } catch (error) {
              results[index] = { ...item, status: "failed", finalText: "", error: error instanceof Error ? error.message : String(error) };
              showProgress(index, results[index]);
              return;
            }
          }
          showProgress(index, { ...item, ...workerModel, status: "running" });
          feeds[index]!.started(namedModel === undefined ? undefined : preservedModel(namedModel));
          const reviewStartedAt = new Date().toISOString();
          // The Result is cut as the tool result cuts it; the reviewer can read the whole of it in the saved session.
          const reviewing = target === undefined ? undefined : { delegationId: target.delegationId,
            prompt: reviewerPrompt({ ...target, material: { ...target.material, result: cutText(target.material.result, target.material.sessionFile) } },
              gateLevels.inForce(ctx).level) };
          const worker = await runWorker({
            task: retried?.task ?? task, cwd: ctx.cwd, agentDir, ...workerTrust, orchestratorSession: ctx.sessionManager, signal: itemSignals[index],
            ...(climb !== undefined ? { sessionId: climb.delegationId } : backgroundCall === undefined ? {} : { sessionId: backgroundCall.delegationIds[index]! }),
            extensionFactories: deps.workerExtensions, instructions: resolution.instructions, tools: resolution.tools,
            ...(namedModel === undefined ? {} : { namedModel }),
            ...(preparedFork === undefined ? {} : { fork: preparedFork }),
            ...(parentDelegationId === undefined ? {} : { parentDelegationId }),
            ...(target === undefined || reviewing === undefined ? {} : { routingConstraints: target.constraints, review: reviewing }),
            ...(climb?.constraints === undefined ? {} : { routingConstraints: climb.constraints }),
            ...(climb?.classification === undefined ? {} : { carriedClassification: climb.classification }),
            onActivity: backgroundCall?.onActivity[index], reports, ...checkInSetup, onSession: onWorkerSession(index),
            onTool: (tool) => showProgress(index, { ...item, ...workerModel, status: "running", ...(tool === undefined ? {} : { tool }) }),
            ...(backgroundCall === undefined ? {} : { onMessageReady: (receive) => backgroundCalls.registerWorker(backgroundCall.delegationIds[index]!, receive) }),
          });
          recordRequirement(worker);
          // A resumed reviewer is not routed again, so its saved instructions carry the review prompt for it.
          // A review that ran on the reviewed delegation's rung is a same-rung review (review.ts).
          const agentName = definition === undefined ? {} : { agent: definition.name };
          saveWorkerOutcome(worker.sessionFile, worker.status, reviewing === undefined ? { instructions: resolution.instructions, tools: resolution.tools, ...agentName, label: item.label ?? retried?.label } : {
            instructions: [reviewing.prompt, ...(resolution.instructions === undefined ? [] : [resolution.instructions])].join("\n\n"),
            tools: resolution.tools, ...agentName, label: item.label, review: { delegationId: reviewing.delegationId, startedAt: reviewStartedAt,
              ...(target !== undefined && servedOnRung(worker.sessionId, target.constraints.excludedRung) ? { sameRung: true as const } : {}) },
          });
          results[index] = { ...item, ...workerModel, ...worker, ...(climb === undefined ? {} : { climb: climb.text }), finalText: cutText(worker.finalText, worker.sessionFile) };
          showProgress(index, results[index]);
        };
        // Every item waits for a slot, in item order after the calls before it; one aborted while queued is not started.
        const runSlot = async (index: number): Promise<void> => {
          if (itemSignals[index]!.aborted || results[index] !== undefined) return;
          const release = await slots.acquire(itemSignals[index]);
          if (release === undefined) return;
          heldSlots[index] = release;
          try {
            if (itemSignals[index]!.aborted || results[index] !== undefined) return;
            await runItem(index);
          } finally { giveUpSlot(index); }
        };
        const lanes = Promise.all(items.map((_, index) => runSlot(index)));
        // The call ends once every item has: an item that never got a worker ends not started.
        const finishCall = async (): Promise<void> => {
          try { await lanes; } finally { unsubscribeTier(); }
          for (let index = 0; index < items.length; index++) {
            if (results[index] === undefined) {
              results[index] = notStarted(index);
              feeds[index]!.ended({ state: "aborted" });
              backgroundCall?.itemFinished(index, outcome(index));
            }
          }
        };
        if (backgroundCall) {
          backgroundCall.finish(finishCall());
          const { delegationIds } = backgroundCall;
          const details: SubagentsBackgroundDetails = { callId: toolCallId, delegationIds };
          const text = [`Background subagents call ${toolCallId} started. Delegation ids, in item order:`, ...delegationIds,
            "Each worker's result follows in its own notice as soon as it finishes; the last item's notice also says the call finished."].join("\n");
          return { content: [{ type: "text", text }], details };
        }
        // A foreground worker releases its own slot while its children finish.
        // Background calls return at once, leaving queued children for a later slot.
        await (parentDelegationId === undefined ? finishCall() : withoutWorkerSlot(ctx.sessionManager.getSessionId(), signal, finishCall));
        const outcomes = results.map((_, index) => outcome(index));
        const details: SubagentsDetails = { results: outcomes.map(({ result }) => result) };
        return { content: [{ type: "text", text: outcomes.map(({ text }) => text).join("\n\n") }], details };
      },
      renderCall: (args, theme) => renderSubagentsCall(args, theme),
      renderResult: (result, options, theme) => renderSubagentsResult(result, options, theme),
    });
    // Registered at load, so a worker's extension set can leave this extension
    // out by its tool. The listing of agent definitions follows at session start,
    // when the project's folder is known.
    registerSubagentsTool(description(WORKER_LIMIT_CEILING), WORKER_LIMIT_CEILING);
    registerSubagentsMessageTool(pi, backgroundCalls);
    // The worker widget started at session_start, orchestrator sessions only
    // (a worker's own copy of this extension shares the board but shows no
    // widget); Down's and alt+a's focus and every /subagents opener reach it here.
    let widget: WorkerWidget | undefined;
    /** Stops the Down arrow's way into the widget. */
    let stopDownEntry: (() => void) | undefined;
    /** Focuses the widget, and after each transcript opened from it returns
     *  to the list with that worker selected. Selecting main exits to the editor. */
    const browseWidget = async (ctx: Pick<ExtensionContext, "ui">): Promise<void> => {
      // This session's widget only: a new session's widget has its own ctx.
      const browsed = widget;
      let select: string | undefined;
      while (browsed !== undefined && widget === browsed) {
        const result = await browsed.focus(ctx.ui, { select });
        if (result.workerId === undefined) return;
        const exit = await openWorker(ctx, result.workerId, userSteering, fullscreenScrollbar(pi));
        if (exit === "main") return;
        select = result.workerId;
      }
    };
    pi.registerCommand("subagents", {
      description: "Open a worker's transcript by delegation id or list number, list every worker of this session, or stop one: /subagents stop <call id | delegation id | all>",
      getArgumentCompletions: (prefix) => {
        const items = [
          { value: "stop", label: "stop", description: "Stop a running background call or worker" },
          ...workerBoard().workers().map((worker, index) => ({
            value: String(index + 1), label: `${index + 1}. ${agentLabel(worker)}`, description: shortTask(worker.task),
          })),
        ];
        const lower = prefix.trim().toLowerCase();
        const matches = items.filter((item) => item.value.toLowerCase().startsWith(lower));
        return matches.length > 0 ? matches : null;
      },
      handler: async (args, ctx) => {
        const trimmed = args.trim();
        if (trimmed === "") {
          const board = workerBoard();
          if (!ctx.hasUI) {
            const workers = board.workers();
            ctx.ui.notify(workers.length === 0 ? "No workers in this session." : workerListing(workers, Date.now()), "info");
            return;
          }
          const workerId = await pickWorker(ctx.ui, board);
          if (workerId !== undefined) await openWorker(ctx, workerId, userSteering, fullscreenScrollbar(pi));
          return;
        }
        // `stop ...` is unchanged from before the picker (background.ts's own `command`);
        // every other argument used to fall through to a fixed usage string or the
        // background-only listing, now replaced by a direct jump or a clear refusal.
        const [verb] = trimmed.split(/\s+/);
        if (verb === "stop") { ctx.ui.notify(backgroundCalls.command(args), "info"); return; }
        const found = findWorker(workerBoard(), trimmed);
        if (found.workerId !== undefined) { await openWorker(ctx, found.workerId, userSteering, fullscreenScrollbar(pi)); return; }
        ctx.ui.notify(found.refusal, "warning");
      },
    });
    pi.registerShortcut("alt+a", {
      description: "Focus the worker widget (Down at the editor's end does too): arrows select a worker, Enter opens its transcript, Esc leaves.",
      handler: async (ctx) => {
        // Not bound by pi itself; guarded to the orchestrator's session, where the widget runs.
        if (isWorkerSession(ctx) || widget === undefined) return;
        await browseWidget(ctx);
      },
    });
    registerSubagentsStatusTool(pi, backgroundCalls);
    registerSubagentsVerdictTool(pi, gateLevels);
    pi.on("session_shutdown", (_event, ctx) => {
      if (!isWorkerSession(ctx)) forgetWorkerSlots(ctx.sessionManager.getSessionId());
      // First, so the workers stopped below never reach the ending session's UI.
      stopDownEntry?.();
      stopDownEntry = undefined;
      widget?.stop();
      widget = undefined;
      sendHeld(false);
      // Ctrl+C leaves background workers running; the session's end stops them, and pi waits for that.
      return backgroundCalls.shutdown();
    });
    /** Registers the tool with the session's worker limit and the agent definitions in `cwd`. */
    const registerForSession = (cwd: string, limit: number) => {
      const definitions = loadAgentDefinitions(agentDefinitionDirs(personalAgentDir(), cwd));
      registerSubagentsTool(`${description(limit)}\n\n${agentDefinitionListing(definitions)}`, limit);
    };
    pi.on("session_start", (_event, ctx) => {
      // A worker's own copy of this extension shares the orchestrator's board, and shows no widget.
      if (!isWorkerSession(ctx)) {
        workerBoard().startSession(ctx.sessionManager.getSessionId());
        stopDownEntry?.();
        widget?.stop();
        widget = ctx.hasUI ? startWorkerWidget(ctx.ui, workerBoard()) : undefined;
        // Down at the editor's end enters the widget below it (faal); the key never reaches the editor then.
        stopDownEntry = widget === undefined ? undefined : ctx.ui.onTerminalInput((data) => {
          if (widget?.downEnters(data) !== true) return undefined;
          // A failure to open a worker must not escape the key handler; the editor has the keyboard again.
          browseWidget(ctx).catch(() => {});
          return { consume: true };
        });
      }
      registerForSession(ctx.cwd, sessionWorkerLimit(ctx.cwd));
    });
    // A limit set for the session holds for its schema and description too: pi checks a call against the schema's maxItems.
    workerLimits.onSet((ctx, limit) => registerForSession(ctx.cwd, limit));
    // The transcript view's bar shows whether the orchestrator is running. A
    // worker's own copy of this extension hears its worker's runs, which are
    // not the orchestrator's. agent_settled, not agent_end: a retry, a
    // compaction or a queued continuation keeps the orchestrator running.
    pi.on("agent_start", (_event, ctx) => { if (!isWorkerSession(ctx)) workerBoard().setOrchestratorState("running"); });
    pi.on("agent_settled", (_event, ctx) => { if (!isWorkerSession(ctx)) workerBoard().setOrchestratorState("idle"); });
    // The terminal sees working while background workers run after the orchestrator's run settled (program-status.ts).
    registerBackgroundWorkStatus(pi, workerBoard());
    // The exploration nudge reminds the orchestrator to delegate research (exploration-nudge.ts).
    const explorationNudge = registerExplorationNudge(pi, logOnce);
    // The orchestrator's git commit and git push always run, and their result and a turn end name the unjudged edits (commit-gate.ts).
    registerCommitGate(pi, logOnce, gateLevels);
    // The orchestrator protocol is in the system prompt of every request of every orchestrator run: added as a
    // prompt starts its run, and put back into any request whose prompt lost it, as in a run a message started
    // (orchestrator-protocol.ts). It ends with the usage line, read from the shared usage store for each request (usage-line.ts).
    const currentUsageLine = () => { const now = deps.now(); return usageLine(readUsageObservations(usageObservationsPath(stateDir()), now), now); };
    // Each orchestrator session's latest handling verdict, as its protocol line (ADR 0020). A run a message starts keeps the last prompt's line.
    const handlingLines = new Map<string, string>();
    onHandlingDecision((event) => { handlingLines.set(event.sessionId, handlingLine(event)); });
    const currentHandlingLine = (ctx: Parameters<typeof isOrchestratorSession>[0]) => handlingLines.get(ctx?.sessionManager?.getSessionId() ?? "");
    pi.on("before_agent_start", (event, ctx) => isOrchestratorSession(ctx)
      ? addOrchestratorProtocol(event, ctx, explorationNudge.threshold, gateLevels.inForce(ctx).level, currentUsageLine(), currentHandlingLine(ctx)) : undefined);
    pi.on("context_with_system", (event, ctx) => isOrchestratorSession(ctx)
      ? keepOrchestratorProtocol(event, ctx, explorationNudge.threshold, gateLevels.inForce(ctx).level, currentUsageLine(), currentHandlingLine(ctx)) : undefined);
  };
}

export default createSubagentsExtension();
