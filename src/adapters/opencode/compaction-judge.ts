/**
 * compaction-judge — LLM keep/drop judge for observation compaction.
 *
 * Replaces the local jevos decision server (removed in 0.4.0: it held ~4 GB
 * resident around the clock). Posts the session's non-structural observations
 * to any OpenAI-compatible chat completions endpoint in fixed-size batches and
 * returns one keep verdict per observation id. Any failure — HTTP error,
 * timeout, unparsable output — yields null for that observation, which the
 * core rule treats as keep (fail-open, same as jev scoring errors were).
 *
 * Drops are two-signal: the judge must say drop AND rate its confidence
 * "high". A lone "drop" verdict stays on the keep side — deletion is the
 * irreversible direction and a single-sample verdict wobbles on borderline
 * items.
 *
 * z.ai note: `thinking` is disabled in the request body. GLM-5.x models think
 * by default, which roughly doubles latency and bills reasoning tokens as
 * output — wasteful for a classification task.
 */

import {
  JUDGE_INSTRUCTIONS,
  buildJudgeItem,
  type CompactObservation,
} from "../../core/compaction.js";

/** Observations per judge request. 40 keeps a batch around 2k prompt tokens. */
const CHUNK_SIZE = 40;
/** Parallel judge requests. Low on purpose: the endpoint is shared with live
 * coding sessions on the same plan, and coding-plan concurrency is per-tier. */
const CONCURRENCY = 2;
/** One retry for transient failures (429 / 5xx / network). Client errors
 * (401, unknown model) fail immediately — they will not fix themselves. */
const RETRY_BACKOFF_MS = 2000;

export interface JudgeLlmConfig {
  /** OpenAI-compatible chat completions base URL (no /chat/completions suffix). */
  baseUrl: string;
  model: string;
  apiKey: string;
}

const SYSTEM_PROMPT = [
  "You audit observations captured from a coding-agent session.",
  'For each observation decide "keep" or "drop". Keep when ' + JUDGE_INSTRUCTIONS,
  "(decisions, discoveries, facts, user instructions, errors and fixes). Drop routine noise",
  "(plain file reads, directory listings, retries, status pings) that adds nothing a later",
  "observation does not already hold. Session-lifecycle telemetry — config loads, LLM",
  "parameter dumps, per-step cost or token reports, heartbeats — is always noise; drop it.",
  'Add "confidence": how certain you are that dropping loses nothing — "high" only for pure',
  'noise, "low" whenever unsure. Reply with JSON only, one entry per observation, no other',
  'text: {"verdicts":[{"id":"<id>","keep":true|false,"confidence":"high"|"medium"|"low"}]}',
].join(" ");

/** Keep verdict per observation id; null = could not be scored (→ keep). */
export async function judgeObservations(
  llm: JudgeLlmConfig,
  timeoutMs: number,
  goal: string,
  observations: CompactObservation[],
): Promise<Map<string, boolean | null>> {
  const scores = new Map<string, boolean | null>(
    observations.map((o) => [o.id, null as boolean | null]),
  );
  const chunks: CompactObservation[][] = [];
  for (let i = 0; i < observations.length; i += CHUNK_SIZE) {
    chunks.push(observations.slice(i, i + CHUNK_SIZE));
  }

  const tasks = chunks.map(
    (chunk) => async (): Promise<void> => {
      try {
        const verdicts = await judgeChunk(llm, timeoutMs, goal, chunk);
        for (const [id, keep] of verdicts) {
          if (scores.has(id)) scores.set(id, keep);
        }
      } catch {
        // Per-chunk fail-open: this chunk's observations stay null (keep),
        // the other chunks still count as scored.
      }
    },
  );
  await runWithConcurrency(tasks, CONCURRENCY);
  return scores;
}

async function judgeChunk(
  llm: JudgeLlmConfig,
  timeoutMs: number,
  goal: string,
  chunk: CompactObservation[],
): Promise<Map<string, boolean>> {
  const content = await chatWithRetry(llm, timeoutMs, [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: judgeUserContent(goal, chunk) },
  ]);
  return parseVerdicts(content, chunk);
}

function judgeUserContent(goal: string, chunk: CompactObservation[]): string {
  return `Session goal: ${goal}\n\nObservations:\n${JSON.stringify(
    chunk.map(buildJudgeItem),
  )}`;
}

interface ChatMessage {
  role: "system" | "user";
  content: string;
}

async function chatWithRetry(
  llm: JudgeLlmConfig,
  timeoutMs: number,
  messages: ChatMessage[],
): Promise<string> {
  const url = `${llm.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (llm.apiKey) headers["Authorization"] = `Bearer ${llm.apiKey}`;
  const body = JSON.stringify({
    model: llm.model,
    temperature: 0,
    thinking: { type: "disabled" },
    messages,
  });

  let lastError: unknown = new Error("llm call did not run");
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      lastError = e; // network error / timeout — retryable
      continue;
    }
    if (!res.ok) {
      if (res.status !== 429 && res.status < 500) {
        throw new Error(`llm ${res.status}`); // client error: no retry
      }
      lastError = new Error(`llm ${res.status}`);
      continue;
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("llm returned no content");
    }
    return content;
  }
  throw lastError;
}

/** Tolerant extraction: accepts {"verdicts":[...]} or a bare [...] array,
 * optionally fenced or wrapped in prose. Ids outside the chunk are ignored. */
function parseVerdicts(
  content: string,
  chunk: CompactObservation[],
): Map<string, boolean> {
  const known = new Set(chunk.map((o) => o.id));
  const verdicts = new Map<string, boolean>();

  const objStart = content.indexOf("{");
  const arrStart = content.indexOf("[");
  const jsonStart =
    objStart === -1
      ? arrStart
      : arrStart === -1
        ? objStart
        : Math.min(objStart, arrStart);
  if (jsonStart === -1) throw new Error("llm output contained no JSON");
  const jsonEnd = Math.max(content.lastIndexOf("}"), content.lastIndexOf("]"));
  if (jsonEnd <= jsonStart) throw new Error("llm output contained no JSON");

  const parsed: unknown = JSON.parse(content.slice(jsonStart, jsonEnd + 1));
  const list: unknown = Array.isArray(parsed)
    ? parsed
    : (parsed as { verdicts?: unknown }).verdicts;
  if (!Array.isArray(list)) throw new Error("llm output had no verdicts array");

  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== "string" || !known.has(e.id)) continue;
    if (typeof e.keep !== "boolean") continue;
    const confidence = typeof e.confidence === "string" ? e.confidence : "";
    // Deletion is the irreversible direction, so a drop only counts when the
    // judge is confident the observation is pure noise. Everything else —
    // keep, low confidence, missing confidence — stays on the keep side.
    if (e.keep === false && confidence === "high") {
      verdicts.set(e.id, false);
    } else {
      verdicts.set(e.id, true);
    }
  }
  if (verdicts.size === 0) throw new Error("llm output had no usable verdicts");
  return verdicts;
}

async function runWithConcurrency(
  tasks: Array<() => Promise<void>>,
  limit: number,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, tasks.length) },
    async () => {
      while (next < tasks.length) {
        const task = tasks[next++];
        await task();
      }
    },
  );
  await Promise.all(workers);
}
