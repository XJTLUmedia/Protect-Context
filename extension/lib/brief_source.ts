/**
 * Store → BriefInput assembly for the pi extension.
 *
 * The assembly used to live inside index.ts, so a brief could only be built by
 * a running pi session. It is now a pure module, because the Python side grew
 * the same reader (`src/protect_context/brief.py`) and the two must render the
 * same text from the same store: `tests/test_brief.py` runs both from one
 * fixture. Anything changed here needs the Python twin changed with it.
 */

import { type BriefInput, BRIEF_MAX_CHECKS, buildBrief } from "./brief.ts";
import { loadConfig } from "./config.ts";
import { readContract } from "./contract.ts";
import type { GuardConfig } from "./defaults.ts";
import type { EventRecord } from "./events.ts";
import {
  type JournalEntry,
  validCheck,
  hasAgentTag,
  sanitizeJournalText,
  intentClassified,
  readJournal,
  recentAgentEntries,
  sanitizeTags,
  trustedEntries,
} from "./journal.ts";
import { failedAttemptsFromLedgers, openLoopsFromMap } from "./loops.ts";
import { trustedRecallPool } from "./recall.ts";
import { eventsPath, loadState, readJsonl } from "./store.ts";
import { outcomeLabel, readVerifyRuns, runsForSession, trustIssues } from "./verify.ts";

/** Raw event ledger rows (the disk view of a session's command history). */
function readEvents(cwd: string): EventRecord[] {
  return readJsonl<EventRecord>(eventsPath(cwd));
}

type Check = { id: string; cmd: string; status: string };

/** The journal supplies suggestions, never permission to execute them.
 * Only results from this session and this exact check can be reused. */
export function collectChecks(
  journal: JournalEntry[],
  cfg: GuardConfig,
  results: ReadonlyMap<string, string> = new Map(),
): Check[] {
  if (!cfg.brief_checks) return [];
  const limit = Math.min(cfg.brief_check_max, BRIEF_MAX_CHECKS);
  const out: Check[] = [];
  for (let i = journal.length - 1; i >= 0 && out.length < limit; i--) {
    const entry = journal[i];
    const cmd = entry.check;
    if (entry.type !== "correction" || typeof cmd !== "string" || !cmd.trim()) continue;
    const id = sanitizeJournalText(entry.id, 40) || "(no id)";
    let status = "NOT RUN";
    if (hasAgentTag(entry.tags)) status = "UNVERIFIED";
    else if (!validCheck(cmd)) status = "INVALID";
    else status = results.get(JSON.stringify([id, cmd])) ?? status;
    out.push({ id, cmd, status });
  }
  return out;
}

/** Called once on session start, only for a project trusted by the host.
 * Brief reads and compaction recovery never start processes. */
export async function runSessionChecks(
  cwd: string,
  cfg: GuardConfig,
  execute: (cmd: string, timeoutMs: number) => Promise<{ code: number; killed: boolean; truncated?: boolean }>,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  const timeoutMs = Math.max(1, Math.min(cfg.brief_check_timeout_s, 30)) * 1000;
  for (const check of collectChecks(readJournal(cwd), cfg)) {
    if (check.status !== "NOT RUN") continue;
    let status = "ERROR";
    try {
      const run = await execute(check.cmd, timeoutMs);
      if (run.truncated) status = "ERROR";
      else if (run.killed) status = "TIMEOUT";
      else if (run.code !== 0) status = "VIOLATED";
      else status = trustIssues(check.cmd).length ? "UNTRUSTED" : "HONORED";
    } catch {
      // The remaining checks and the owner's brief still matter.
    }
    results.set(JSON.stringify([check.id, check.cmd]), status);
  }
  return results;
}

/** Inputs `buildBrief` needs, read from the shared store. */
export function briefInputsFromStore(
  cwd: string,
  sessionId: string,
  cfg: GuardConfig = loadConfig(cwd).config,
  results?: ReadonlyMap<string, string>,
): BriefInput {
  const journal = readJournal(cwd);
  const runs = runsForSession(readVerifyRuns(cwd), sessionId);
  const last = runs.length > 0 ? runs[runs.length - 1] : null;
  const loops = openLoopsFromMap(
    failedAttemptsFromLedgers(readEvents(cwd), runs, sessionId),
    cfg.loop_block_after,
    cfg.loop_reset_after_s * 1000,
  ).slice(0, 2);
  return {
    task: loadState(cwd)?.task?.text ?? null,
    contract: readContract(cwd).constraints,
    // Full lists, never pre-sliced: buildBrief owns the caps and reports how
    // many rows each cap hid.
    precedents: [...journal].reverse().filter((entry) =>
      ["decision", "correction", "note"].includes(entry.type) && !hasAgentTag(entry.tags)
      && sanitizeTags(entry.tags).some((tag) => tag.toLowerCase() === "lesson"),
    ),
    precedentsCap: cfg.brief_max_precedents,
    decisions: trustedEntries(journal, "decision"),
    corrections: trustedEntries(journal, "correction"),
    unverifiedCorrections: recentAgentEntries(journal, journal.length).filter(
      (entry) => entry.type === "correction",
    ),
    agentNotes: recentAgentEntries(journal, journal.length).filter(
      (entry) => entry.type !== "correction",
    ),
    recallPool: trustedRecallPool(journal),
    // Newest first and uncapped: buildBrief applies BRIEF_MAX_INTENT and says
    // how many it hid, so a capped brief never implies the list ended.
    ownerIntent: [...intentClassified(journal)]
      .reverse()
      .map(({ entry }) => ({ type: entry.type, text: entry.text, tags: entry.tags })),
    loops,
    // The trust label travels with the id: a masked exit 0 must never read like
    // a clean run on the line that anchors evidence-before-success.
    checks: collectChecks(journal, cfg, results),
    checksDisabled: !cfg.brief_checks || cfg.brief_check_max === 0,
    lastEvidence: last
      ? { id: last.id, exit: last.exit, cmd: last.cmd, ms: last.ms, label: outcomeLabel(last) }
      : null,
  };
}

/** Compose the brief for this project and session from the shared store. */
export function composeBriefFromStore(
  cwd: string,
  sessionId: string,
  cfg: GuardConfig = loadConfig(cwd).config,
  results?: ReadonlyMap<string, string>,
): string {
  return buildBrief(briefInputsFromStore(cwd, sessionId, cfg, results));
}
