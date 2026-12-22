import { existsSync } from "node:fs";

export function isLimitError(error: string): boolean {
  return /rate.?limit|usage.?limit|out of (?:extra )?usage|quota.{0,30}(exceed|exhaust|limit)|too many requests|\\b429\\b|hit your.{0,30}limit|credit balance|insufficient.{0,20}(credit|quota)/i.test(error);
}

export type TokenCounts = { input: number; output: number; cacheRead: number };
export type TokenMap = Record<string, TokenCounts>;

type AssistantMessage = {
  role?: string;
  provider?: string;
  model?: string;
  content?: unknown;
  usage?: { input?: number; output?: number; cacheRead?: number };
};

function assistantEnds(lines: string): AssistantMessage[] {
  const out: AssistantMessage[] = [];
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    let event: { type?: string; message?: AssistantMessage };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "message_end" && event.message?.role === "assistant") out.push(event.message);
  }
  return out;
}

/** Sums usage over assistant message_end events only; message_update and agent_end (which repeats messages) are ignored. */
export function sumTokens(lines: string): TokenMap {
  const totals: TokenMap = {};
  for (const m of assistantEnds(lines)) {
    if (!m.usage) continue;
    const key = `${m.provider ?? "unknown"}/${m.model ?? "unknown"}`;
    const t = (totals[key] ??= { input: 0, output: 0, cacheRead: 0 });
    t.input += m.usage.input ?? 0;
    t.output += m.usage.output ?? 0;
    t.cacheRead += m.usage.cacheRead ?? 0;
  }
  return totals;
}

/** Sum persisted main/worker messages and usage entries once, including shared fork history only once. */
export function sumSessionTokens(sessionFiles: string[]): TokenMap {
  const seen = new Set<string>();
  const events: string[] = [];
  for (const contents of sessionFiles) for (const line of contents.split("\n")) {
    try {
      const entry = JSON.parse(line);
      const message = entry.type === "message" ? entry.message : entry.type === "usage" ? { ...entry, role: "assistant" } : undefined;
      if (message?.role !== "assistant" || !message.usage) continue;
      const key = entry.id ? `${entry.id}:${JSON.stringify(message)}` : JSON.stringify(message);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(JSON.stringify({ type: "message_end", message }));
    } catch { /* A killed process may leave an incomplete final line. */ }
  }
  return sumTokens(events.join("\n"));
}

/** Text of the last assistant message_end, or "" if none. */
export function finalAnswer(lines: string): string {
  const last = assistantEnds(lines).at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (!Array.isArray(last.content)) return "";
  return last.content
    .filter((c): c is { type: string; text: string } => !!c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("");
}

/** Resume: a run with an existing result.json is skipped. */
export function shouldSkipRun(resultPath: string): boolean {
  return existsSync(resultPath);
}

const rate = (xs: boolean[]) => xs.filter(Boolean).length / xs.length;

/** A flip is an absolute pass-rate difference >= 2/3, only with >= 3 results per arm. */
export function computeFlip(single: boolean[], orchestrator: boolean[]): boolean {
  if (single.length < 3 || orchestrator.length < 3) return false;
  return Math.abs(rate(single) - rate(orchestrator)) >= 2 / 3 - 1e-9;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
