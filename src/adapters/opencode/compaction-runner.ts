/**
 * compaction-runner — adapter glue for observation compaction.
 *
 * On session end, fetches the session's observations from agentmemory,
 * applies the two-layer filter from core/compaction — L1 structural rules,
 * then the LLM keep/drop judge (compaction-judge.ts, which replaced the
 * local jevos server in 0.4.0) — writes a report file, and hands drop
 * verdicts to compaction-deleter for real deletion.
 *
 * Every failure path returns null so the hook degrades to "compaction
 * did not run" (the existing pipeline is untouched).
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  compactObservations,
  dropRate,
  structuralDropReason,
  type CompactObservation,
  type CompactionResult,
} from "../../core/compaction.js";
import { findSession, listObservations } from "./client.js";
import { getConfig } from "./hooks/_shared.js";
import { judgeObservations } from "./compaction-judge.js";
import { deleteDroppedObservations } from "./compaction-deleter.js";

const DEBUG = process.env.OH_AM_DEBUG === "1";

export async function runSessionCompaction(
  sessionId: string,
  project: string | null,
): Promise<CompactionResult | null> {
  const cfg = getConfig().compaction;
  if (!cfg.enabled) return null;
  if (!cfg.llm.baseUrl || !cfg.llm.model) {
    warnMissingLlmConfig();
    return null;
  }

  try {
    const [sessionRow, rawObservations] = await Promise.all([
      findSession(sessionId),
      listObservations(sessionId, cfg.maxObservations),
    ]);
    if (rawObservations.length === 0) return null;

    const observations: CompactObservation[] = rawObservations.map((o) => ({
      id: o.id,
      type: o.type,
      title: o.title,
      narrative: o.narrative,
      facts: o.facts,
      files: o.files,
      importance: o.importance,
      timestamp: o.timestamp,
    }));

    const goal = (sessionRow?.firstPrompt ?? "").slice(0, 200) ||
      "recent coding session observations";

    const toScore = observations.filter((o) => structuralDropReason(o) === null);
    const scores = await judgeObservations(cfg.llm, cfg.timeoutMs, goal, toScore);

    const result = compactObservations(
      goal,
      observations,
      scores,
      { importanceGuard: cfg.importanceGuard },
      { sessionId, project },
    );

    if (toScore.length > 0 && result.scoredCount === 0) {
      if (DEBUG) {
        console.error(
          `[oh-am] compaction skipped for ${sessionId}: judge unreachable (${result.errorCount} errors)`,
        );
      }
      return null;
    }

    await writeReport(cfg.outputDir, result);
    await deleteDroppedObservations(result, cfg);

    if (DEBUG) {
      console.error(
        `[oh-am] compaction ${sessionId}: kept ${result.keptCount}/${result.verdicts.length}, drop ${(dropRate(result) * 100).toFixed(1)}%, errors ${result.errorCount}`,
      );
    }
    return result;
  } catch (e) {
    if (DEBUG) {
      console.error(
        `[oh-am] compaction failed for ${sessionId}:`,
        (e as Error).message,
      );
    }
    return null;
  }
}

let warnedMissingLlm = false;

/** Compaction enabled but no judge configured — this used to skip silently
 * for weeks (see CHANGELOG 0.4.0). Warn once per plugin process. */
function warnMissingLlmConfig(): void {
  if (warnedMissingLlm) return;
  warnedMissingLlm = true;
  console.error(
    "[oh-am] compaction enabled but compaction.llm.baseUrl/model is not set — configure compaction.llm in oh-am.jsonc, or set compaction.enabled=false",
  );
}

export async function writeReport(
  outputDir: string,
  result: CompactionResult,
): Promise<void> {
  const dir = outputDir.startsWith("~")
    ? path.join(os.homedir(), outputDir.slice(1))
    : outputDir;
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${result.sessionId}.json`);
  await writeFile(file, JSON.stringify(result, null, 2), "utf8");
}

/** Whether a compaction report already exists on disk for this session. */
export async function reportExists(
  outputDir: string,
  sessionId: string,
): Promise<boolean> {
  const dir = outputDir.startsWith("~")
    ? path.join(os.homedir(), outputDir.slice(1))
    : outputDir;
  try {
    await stat(path.join(dir, `${sessionId}.json`));
    return true;
  } catch {
    return false;
  }
}
