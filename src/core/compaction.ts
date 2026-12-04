/**
 * Observation compaction — two-layer decision logic.
 *
 * Layer 1 (structural, no model): empty observations and lifecycle telemetry
 * event types are dropped outright without calling the judge LLM. Benchmark
 * (2026-10-02, 3,274 obs) showed ~85% of noise is identifiable by
 * type/emptiness alone.
 *
 * Layer 2 (model): remaining observations are judged keep/drop by a
 * configurable LLM (see the adapter's compaction-judge.ts — replaces the
 * local jevos server, removed in 0.4.0 for its ~4 GB resident footprint).
 * The rule:
 *
 *   keep iff the judge says keep OR importance >= 2
 *
 * Everything here is data-in/data-out; the adapter owns fetch, file I/O,
 * deletion, and timeouts.
 */

/** The compaction keep/drop rule, sent to the judge LLM. */
export const JUDGE_INSTRUCTIONS =
  "Knowing that this event or tool call happened, with its input, still matters for the ongoing task.";

/** Event types that are pure lifecycle telemetry regardless of payload. */
const LIFECYCLE_TELEMETRY_TYPES = new Set([
  "config_loaded",
  "llm_params",
  "step_finish",
]);

/**
 * Compressed (server-classified) observation types that must never be
 * deleted, no matter what the judge says. The server's own classifier already
 * judged these valuable, and it re-rates importance unreliably — on 0.9.34 a
 * "decision" observation was compressed down to importance 0 and then
 * high-confidence-dropped by the judge. Protection is the safe direction:
 * worst case an undeleted observation costs context, not lost facts.
 */
const JUDGE_PROTECTED_TYPES = new Set([
  "decision",
  "lesson",
  "error",
  "insight",
  "instruction",
  "preference",
  "fact",
]);

export type StructuralDropReason = "empty" | "lifecycle-telemetry";
export type VerdictReason = StructuralDropReason | "llm" | "llm-error";

export interface CompactObservation {
  id: string;
  type?: string | null;
  title?: string | null;
  narrative?: string | null;
  facts?: string[];
  files?: string[];
  importance?: number;
  /** ISO timestamp — used to age-gate the empty-observation rule. */
  timestamp?: string | null;
}

export interface ObservationScore {
  id: string;
  /** Judge verdict; null when the observation could not be scored. */
  keep: boolean | null;
}

export interface CompactionThresholds {
  importanceGuard: number;
}

export interface CompactionVerdict {
  id: string;
  /** Judge verdict; null when the observation could not be scored. */
  keep: boolean | null;
  importance: number;
  kept: boolean;
  guarded: boolean;
  /** Why this verdict was reached. */
  reason: VerdictReason;
  /** Content snapshot for dropped observations — post-deletion audit/re-ingest. */
  snapshot?: { title: string | null; excerpt: string };
  /** Set by the deleter after the observation was actually removed. */
  deletedAt?: string;
}

export interface CompactionResult {
  sessionId: string;
  project: string | null;
  goal: string;
  scoredCount: number;
  errorCount: number;
  keptCount: number;
  droppedCount: number;
  verdicts: CompactionVerdict[];
  createdAt: string;
}

/**
 * One observation as the judge LLM sees it. The calibrated truncation limits
 * keep a 40-observation batch around 2k prompt tokens.
 */
export function buildJudgeItem(obs: CompactObservation): Record<string, unknown> {
  return {
    id: obs.id,
    type: obs.type ?? null,
    title: truncate(obs.title ?? "", 120),
    narrative: truncate(obs.narrative ?? "", 400),
    facts: truncate((obs.facts ?? []).slice(0, 4).join("; "), 300),
    files: (obs.files ?? []).slice(0, 3),
  };
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}

/**
 * Observations younger than this are never structurally dropped as "empty":
 * the agentmemory server enriches raw observations asynchronously, so a fresh
 * null-title observation may simply not be enriched yet. Only observations
 * that stayed empty well past any plausible enrichment lag are true noise
 * (the August-corpus nulls sat un-enriched for weeks).
 */
export const ENRICHMENT_GRACE_MS = 5 * 60 * 1000;

/**
 * Layer-1 structural filter. Returns the forced-drop reason, or null when the
 * observation needs Layer-2 (judge LLM) judgment.
 *
 * The "empty" verdict is age-gated (see ENRICHMENT_GRACE_MS) so pending
 * enrichment can never be mistaken for permanent emptiness. Type-blocklisted
 * telemetry needs no gate — a null type simply never matches the blocklist
 * and falls through to the judge (fail-open keep) until enrichment assigns a
 * type.
 */
export function structuralDropReason(
  obs: CompactObservation,
  nowMs: number = Date.now(),
): StructuralDropReason | null {
  const title = (obs.title ?? "").trim();
  const narrative = (obs.narrative ?? "").trim();
  if (!title && !narrative) {
    const ts = obs.timestamp ? Date.parse(obs.timestamp) : NaN;
    if (Number.isFinite(ts) && nowMs - ts < ENRICHMENT_GRACE_MS) return null;
    return "empty";
  }
  if (LIFECYCLE_TELEMETRY_TYPES.has(obs.type ?? "")) {
    return "lifecycle-telemetry";
  }
  return null;
}

function snapshotOf(obs: CompactObservation): {
  title: string | null;
  excerpt: string;
} {
  const facts = (obs.facts ?? []).slice(0, 4).join("; ");
  const excerpt = truncate(
    [obs.narrative ?? "", facts].filter((s) => s.length > 0).join(" | "),
    500,
  );
  return { title: obs.title ?? null, excerpt };
}

export function shouldKeep(
  keep: boolean | null,
  importance: number,
  thresholds: CompactionThresholds,
): { kept: boolean; guarded: boolean } {
  if ((importance ?? 0) >= thresholds.importanceGuard) {
    return { kept: true, guarded: true };
  }
  if (keep === null) {
    return { kept: true, guarded: false };
  }
  return { kept: keep, guarded: false };
}

export function compactObservations(
  goal: string,
  observations: CompactObservation[],
  scores: Map<string, boolean | null>,
  thresholds: CompactionThresholds,
  meta: { sessionId: string; project: string | null; createdAt?: string },
): CompactionResult {
  const verdicts: CompactionVerdict[] = observations.map((obs) => {
    const keep = scores.get(obs.id) ?? null;
    const importance = obs.importance ?? 0;
    const structural = structuralDropReason(obs);
    if (structural) {
      return {
        id: obs.id,
        keep: null,
        importance,
        kept: false,
        guarded: false,
        reason: structural,
        snapshot: snapshotOf(obs),
      };
    }
    const { kept, guarded } = shouldKeep(keep, importance, thresholds);
    const reason: VerdictReason = keep === null ? "llm-error" : "llm";
    // Type backstop: the classifier already said this is valuable, so a judge
    // drop must not delete it (see JUDGE_PROTECTED_TYPES).
    const typeProtected = !kept && JUDGE_PROTECTED_TYPES.has(obs.type ?? "");
    const verdict: CompactionVerdict = {
      id: obs.id,
      keep,
      importance,
      kept: kept || typeProtected,
      guarded: guarded || typeProtected,
      reason,
    };
    if (!kept) verdict.snapshot = snapshotOf(obs);
    return verdict;
  });
  const scoredCount = verdicts.filter((v) => v.reason === "llm").length;
  const keptCount = verdicts.filter((v) => v.kept).length;
  return {
    sessionId: meta.sessionId,
    project: meta.project,
    goal,
    scoredCount,
    errorCount: verdicts.filter((v) => v.reason === "llm-error").length,
    keptCount,
    droppedCount: verdicts.length - keptCount,
    verdicts,
    createdAt: meta.createdAt ?? new Date().toISOString(),
  };
}

export function dropRate(result: CompactionResult): number {
  const total = result.verdicts.length;
  if (total === 0) return 0;
  return result.droppedCount / total;
}
