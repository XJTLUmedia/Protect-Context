/**
 * Store access for `.agent-guard/` (SPEC §2).
 * All store writers use the shared lease. File replacements use write-file-atomic.
 *
 * Appends are serialized by the shared atomic-directory lease below and are
 * single O_APPEND line writes.
 */

import {
  mkdirSync,
  appendFileSync,
  readFileSync,
  existsSync,
  renameSync,
  writeFileSync,
  statSync,
  lstatSync,
  rmSync,
  realpathSync,
  openSync,
  readSync,
  writeSync,
  closeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hostname, homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import writeFileAtomic from "write-file-atomic";

import {
  ledgerFiles, linkedStore, parseLedgerLine, regularFile, retentionFor, segmentPath, STORE_DIR_NAME,
} from "./ledger.mjs";

export { ledgerFiles, LEDGER_MAX_BYTES, LEDGER_SEGMENTS, PROJECT_RETENTION, STORE_DIR_NAME } from "./ledger.mjs";

function checkStoreDirectory(dir: string): void {
  if (linkedStore(dir)) throw new Error(`Refusing to write through a linked project store: ${dir}`);
}

export function storeDir(cwd: string): string {
  return join(cwd, STORE_DIR_NAME);
}

export function ensureStore(cwd: string): string {
  const dir = storeDir(cwd);
  checkStoreDirectory(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const USER_DIR_ENV = "PC_USER_DIR";

/** Personal layer directory (SPEC §2): PC_USER_DIR, else $XDG_CONFIG_HOME,
 * else ~/.config, always under `protect-context/`. Read at call time so tests
 * and dotfiles-managed machines can redirect it. */
export function userDir(): string {
  const override = (process.env[USER_DIR_ENV] ?? "").trim();
  if (override !== "") return override;
  const xdg = (process.env.XDG_CONFIG_HOME ?? "").trim();
  return join(xdg !== "" ? xdg : join(homedir(), ".config"), "protect-context");
}

export function userContractPath(): string {
  return join(userDir(), "contract.json");
}

export function userConfigPath(): string {
  return join(userDir(), "config.json");
}

export function configPath(cwd: string): string {
  return join(storeDir(cwd), "config.json");
}
export function contractPath(cwd: string): string {
  return join(storeDir(cwd), "contract.json");
}
export function journalPath(cwd: string): string {
  return join(storeDir(cwd), "journal.jsonl");
}
export function eventsPath(cwd: string): string {
  return join(storeDir(cwd), "events.jsonl");
}
export function verifyRunsPath(cwd: string): string {
  return join(storeDir(cwd), "verify_runs.jsonl");
}
export function statePath(cwd: string): string {
  return join(storeDir(cwd), "state.json");
}

// ---------------------------------------------------------------------------
// Cross-runtime store lock. mkdir is the one atomic primitive shared by Node
// and Python without a runtime dependency. The owner record prevents one
// process from releasing another's lease; stale recovery is both age-gated
// and same-host PID-aware, so a live lock is never broken merely because a
// 500 ms timer elapsed.

export const STORE_LOCK_MIN_STALE_MS = 10_000;
export const STORE_LOCK_STALE_MS = 30_000;
export const STORE_LOCK_TIMEOUT_MS = 5_000;
export const STORE_LOCK_RETRY_MS = 25;
const LOCK_DIR_NAME = ".lock.d";
const LOCK_OWNER_NAME = "owner.json";
const LOCK_REAP_MARKER_NAME = ".reap-marker";
const LOCK_RENAME_TIMEOUT_MS = 1_000;
const LOCK_RENAME_RETRY_MS = 5;

export interface StoreLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryMs?: number;
}

interface LockOwner {
  token: string;
  pid: number;
  hostname: string;
  created_ms: number;
}

interface LockSnapshot {
  identity: { dev: number; ino: number };
  mtimeMs: number;
  owner: LockOwner | null;
}

interface HeldStoreLock {
  depth: number;
}

const heldStoreLocks = new Map<string, HeldStoreLock>();

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  try {
    Atomics.wait(sleepBuffer, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy-wait fallback when Atomics.wait is unavailable on this thread
    }
  }
}

function renameLease(source: string, destination: string): void {
  const deadline = performance.now() + LOCK_RENAME_TIMEOUT_MS;
  for (;;) {
    try {
      renameSync(source, destination);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const transient = process.platform === "win32" && ["EACCES", "EBUSY", "EPERM"].includes(code ?? "");
      if (!transient || performance.now() >= deadline) throw err;
      sleepSync(Math.min(LOCK_RENAME_RETRY_MS, Math.max(1, deadline - performance.now())));
    }
  }
}

function readLockOwner(lockDir: string): LockOwner | null {
  try {
    const value = JSON.parse(readFileSync(join(lockDir, LOCK_OWNER_NAME), "utf8")) as Partial<LockOwner>;
    return typeof value?.token === "string" && value.token.length > 0 ? (value as LockOwner) : null;
  } catch {
    return null;
  }
}

function pidIsLive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || (pid as number) > 2_147_483_647) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return false;
    // EPERM and unknown platform failures are conservative: they do not grant
    // permission to steal a possibly-live lock.
    return true;
  }
}

function sameHost(value: unknown): boolean {
  return typeof value === "string" && value.toLowerCase() === hostname().toLowerCase();
}

function lockSnapshot(lockDir: string): LockSnapshot | null {
  try {
    const before = lstatSync(lockDir);
    if (!before.isDirectory()) return null;
    const owner = readLockOwner(lockDir);
    const after = lstatSync(lockDir);
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) return null;
    return { identity: { dev: after.dev, ino: after.ino }, mtimeMs: after.mtimeMs, owner };
  } catch {
    return null;
  }
}

function snapshotIsStale(snapshot: LockSnapshot, staleMs: number): boolean {
  const ageMs = Date.now() - snapshot.mtimeMs;
  if (ageMs < staleMs) return false;
  if (snapshot.owner === null) return true;
  // Age alone cannot prove a foreign-host owner dead. Failing closed avoids
  // stealing a legitimate long-running lease on a shared filesystem.
  if (!sameHost(snapshot.owner.hostname)) return false;
  return !pidIsLive(snapshot.owner.pid);
}

function sameSnapshot(left: LockSnapshot, right: LockSnapshot): boolean {
  return left.identity.dev === right.identity.dev
    && left.identity.ino === right.identity.ino
    && left.owner?.token === right.owner?.token;
}

function staleTombPath(lockDir: string, snapshot: LockSnapshot): string {
  const token = snapshot.owner?.token ?? "unowned";
  const material = `${snapshot.identity.dev}:${snapshot.identity.ino}:${token}`;
  const key = createHash("sha256").update(material).digest("hex").slice(0, 24);
  return `${lockDir}.stale.${key}`;
}

function markStaleLock(lockDir: string): boolean {
  try {
    writeFileSync(join(lockDir, LOCK_REAP_MARKER_NAME), "protect-context stale lease quarantine\n", {
      encoding: "utf8",
      flag: "wx",
    });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return true;
    return false;
  }
}

function oldEnoughToReap(lockDir: string, staleMs: number): boolean {
  try {
    const value = lstatSync(lockDir);
    return value.isDirectory() && Date.now() - value.mtimeMs >= staleMs;
  } catch {
    return false;
  }
}

function breakStaleLock(lockDir: string, staleMs: number): boolean {
  // The normal contention path needs only one stat. Avoid repeatedly opening
  // owner.json: on Windows that can transiently prevent the owner from
  // renaming its directory during release.
  if (!oldEnoughToReap(lockDir, staleMs)) return false;
  const observed = lockSnapshot(lockDir);
  if (observed === null || !snapshotIsStale(observed, staleMs)) return false;
  const tomb = staleTombPath(lockDir, observed);
  if (existsSync(tomb) || !markStaleLock(lockDir)) return false;

  // Adding the marker refreshes mtime. The original snapshot was already
  // age/liveness checked, so only identity and owner must remain unchanged.
  const current = lockSnapshot(lockDir);
  if (current === null || !sameSnapshot(observed, current)) return false;
  try {
    renameLease(lockDir, tomb);
  } catch {
    return false;
  }
  const moved = lockSnapshot(tomb);
  if (moved === null || !sameSnapshot(current, moved)) {
    try {
      if (!existsSync(lockDir)) renameLease(tomb, lockDir);
    } catch {
      // Do not delete an object whose identity could not be verified.
    }
    return false;
  }
  // The non-empty tomb is deliberately retained as a durable guard against a
  // delayed breaker moving a replacement lease after this process exits.
  return true;
}

function releaseStoreLock(lockDir: string, token: string): void {
  const observed = lockSnapshot(lockDir);
  if (observed?.owner?.token !== token) {
    throw new Error(`store lock ownership changed before release: ${lockDir}`);
  }
  const tomb = `${lockDir}.release.${process.pid}.${randomBytes(8).toString("hex")}`;
  try {
    renameLease(lockDir, tomb);
  } catch (err) {
    throw new Error(`could not release store lock ${lockDir}`, { cause: err });
  }
  const moved = lockSnapshot(tomb);
  if (moved === null || !sameSnapshot(observed, moved)) {
    try {
      if (!existsSync(lockDir)) renameLease(tomb, lockDir);
    } catch {
      // Preserve the unexpected object under its quarantine name.
    }
    throw new Error(`store lock ownership changed before release: ${lockDir}`);
  }
  try {
    rmSync(tomb, { recursive: true, force: true });
  } catch (err) {
    throw new Error(`could not clean released store lock ${tomb}`, { cause: err });
  }
}

function lockNumber(value: number | undefined, fallback: number, minimum: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(minimum, value) : fallback;
}

/** Run `fn` while holding the shared cross-runtime store lease for `dir`.
 * Acquisition either succeeds or throws; protected code never runs unlocked. */
export function withStoreLock<T>(dir: string, fn: () => T, options: StoreLockOptions = {}): T {
  checkStoreDirectory(dir);
  mkdirSync(dir, { recursive: true });
  const lockDir = join(realpathSync(dir), LOCK_DIR_NAME);
  const alreadyHeld = heldStoreLocks.get(lockDir);
  if (alreadyHeld) {
    alreadyHeld.depth += 1;
    try {
      return fn();
    } finally {
      alreadyHeld.depth -= 1;
    }
  }

  const timeoutMs = lockNumber(options.timeoutMs, STORE_LOCK_TIMEOUT_MS, 0);
  const staleMs = lockNumber(options.staleMs, STORE_LOCK_STALE_MS, STORE_LOCK_MIN_STALE_MS);
  const retryMs = lockNumber(options.retryMs, STORE_LOCK_RETRY_MS, 1);
  const deadline = performance.now() + timeoutMs;
  const token = randomBytes(16).toString("hex");

  for (;;) {
    try {
      mkdirSync(lockDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      if (breakStaleLock(lockDir, staleMs)) continue;
      if (performance.now() >= deadline) {
        throw new Error(`timed out acquiring store lock ${lockDir}`);
      }
      sleepSync(Math.min(retryMs, Math.max(1, deadline - performance.now())));
      continue;
    }

    const owner: LockOwner = {
      token,
      pid: process.pid,
      hostname: hostname(),
      created_ms: Date.now(),
    };
    try {
      writeFileSync(join(lockDir, LOCK_OWNER_NAME), `${JSON.stringify(owner)}\n`, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      try {
        rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // The original initialization error is more useful to the caller.
      }
      throw err;
    }
    break;
  }
  heldStoreLocks.set(lockDir, { depth: 1 });
  try {
    return fn();
  } finally {
    heldStoreLocks.delete(lockDir);
    releaseStoreLock(lockDir, token);
  }
}

/** If a crashed writer left a partial line, start the next record on its own
 * line. Otherwise the next append glues two JSON values into one unreadable
 * line and both are dropped. The torn tail stays and is skipped as malformed. */
function isolateTornTail(file: string): void {
  let size = 0;
  try {
    const st = statSync(file);
    if (!st.isFile()) return;
    size = st.size;
  } catch {
    return;
  }
  if (size <= 0) return;
  const fd = openSync(file, "r+");
  try {
    const buf = Buffer.alloc(1);
    const n = readSync(fd, buf, 0, 1, size - 1);
    // offset, length, position — the third argument is not the file position.
    if (n === 1 && buf[0] !== 0x0a) writeSync(fd, Buffer.from("\n"), 0, 1, size);
  } catch {
    // A tail we cannot repair must not crash the writer.
  } finally {
    closeSync(fd);
  }
}

/** Append one JSON record as a single O_APPEND line write. The caller must
 *  already hold the store lock (see withStoreLock). */
export function appendJsonlLocked(file: string, record: unknown): void {
  checkStoreTarget(file);
  isolateTornTail(file);
  maybeRotateLedger(file);
  appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Existing file text, or "" when it is absent or unreadable. Used to size a
 *  write against what it replaced; never throws. */
export function readTextIfExists(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Only capture readable, small project text. Missing files start empty.
 * A skipped snapshot returns null, never a fictitious full-file change. */
export function projectTextSnapshot(cwd: string, name: string): string | null {
  const file = resolve(cwd, name);
  const outside = (path: string) => isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`);
  if (outside(relative(cwd, file))) return null;
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return "";
    if (!st.isFile() || st.size > 1_048_576 || outside(relative(realpathSync(cwd), realpathSync(file)))) return null;
    const bytes = readFileSync(file);
    if (bytes.includes(0)) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Replace a ledger's base file with `rows`, atomically and under the lock.
 *  Mirrors store.rewrite_jsonl: used for one-shot repairs that must not
 *  interleave with a concurrent append. Rotated segments are untouched. */
export function rewriteJsonl(file: string, rows: unknown[]): void {
  withStoreLock(dirname(file), () => {
    const body = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
    replaceFile(file, body);
  });
}

/** Append one JSON record under the shared cross-runtime store lock. */
export function appendJsonl(file: string, record: unknown): void {
  withStoreLock(dirname(file), () => appendJsonlLocked(file, record));
}

/** File identity matters when a peer atomically replaces equal-size records. */
export function fileStamp(file: string): string | null {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st?.isFile() || st.nlink !== 1n) return null;
  return `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
}

export function ledgerStamp(file: string): string {
  return ledgerFiles(file).map((part) => `${part}:${fileStamp(part)}`).join("|");
}

const jsonlCache = new Map<string, { stamp: string; data: unknown[] }>();

/** Journal tags whose rows must outlive ledger rotation (SPEC §2): a lesson is
 *  durable by definition, but the journal rotates like any other ledger, so
 *  rotation would eventually delete the oldest lessons. They move to
 *  the newest retained segment before the last copy is replaced. */
const PINNED_TAGS = new Set(["lesson"]);

function isPinnedRow(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const tags = (row as { tags?: unknown }).tags;
  return (
    Array.isArray(tags) &&
    tags.some((tag) => typeof tag === "string" && PINNED_TAGS.has(tag.toLowerCase()))
  );
}

function rowKey(row: unknown): string {
  const r = row as { id?: unknown; ts?: unknown; text?: unknown };
  return JSON.stringify([r.id, r.ts, r.text]);
}

/** Save surviving lessons BEFORE overwriting their last copy. A failed write
 * stops rotation, leaving the original segment intact for the next attempt. */
function preserveLessons(file: string, dropped: string): void {
  if (basename(file) !== "journal.jsonl" || !existsSync(dropped)) return;
  const carried = readSegment<unknown>(dropped).filter(isPinnedRow);
  if (carried.length === 0) return;
  const surviving = new Set<string>();
  for (const part of ledgerFiles(file)) {
    if (part === dropped) continue;
    for (const row of readSegment<unknown>(part)) {
      if (isPinnedRow(row)) surviving.add(rowKey(row));
    }
  }
  const fresh: string[] = [];
  for (const row of carried) {
    const key = rowKey(row);
    if (!surviving.has(key)) fresh.push(JSON.stringify(row));
    surviving.add(key);
  }
  if (fresh.length) appendFileSync(file, fresh.join("\n") + "\n", { encoding: "utf8", flush: true });
}

function maybeRotateLedger(file: string): void {
  const { bytes, segments } = retentionFor(file);
  if ((lstatSync(file, { throwIfNoEntry: false })?.size ?? 0) < bytes) return;
  for (let i = 1; i <= segments; i++) checkStoreTarget(segmentPath(file, i));
  if (existsSync(segmentPath(file, segments - 1))) preserveLessons(file, segmentPath(file, segments));
  for (let index = segments - 1; index >= 1; index -= 1) {
    const src = segmentPath(file, index);
    if (existsSync(src)) renameSync(src, segmentPath(file, index + 1));
  }
  renameSync(file, segmentPath(file, 1));
}

export function readSegment<T>(file: string): T[] {
  const stamp = fileStamp(file);
  if (!stamp || linkedStore(dirname(file))) return [];
  const cached = jsonlCache.get(file);
  if (cached?.stamp === stamp) return cached.data as T[];
  const data: unknown[] = [];
  const text = readFileSync(file, "utf8");
  for (const line of text.split("\n")) {
    const record = parseLedgerLine(line);
    if (record !== null) data.push(record);
  }
  if (jsonlCache.size >= 32 && !jsonlCache.has(file)) jsonlCache.delete(jsonlCache.keys().next().value!);
  if (data.length <= 50_000 && text.length <= 8_388_608) jsonlCache.set(file, { stamp, data });
  return data as T[];
}

/** Read a ledger into object records, oldest row first across rotated
 *  segments; missing file → []. Malformed and non-object lines are skipped,
 *  matching the Python ledger reader. Results are cached by mtime+size. */
export function readJsonl<T>(file: string): T[] {
  const data: unknown[] = [];
  for (const segment of ledgerFiles(file)) {
    // A valid segment can hold more rows than the JS function argument limit.
    try {
      for (const row of readSegment<T>(segment)) data.push(row);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A peer rotated the file between the directory listing and the read.
    }
  }
  return data as T[];
}

export function readJson<T>(file: string): T | null {
  try {
    if (linkedStore(dirname(file)) || !regularFile(file)) return null;
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Never follow a store file link when replacing or appending to it. */
function checkStoreTarget(file: string): void {
  checkStoreDirectory(dirname(file));
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink > 1)) {
    throw new Error(`Refusing to write a linked or special store file: ${file}`);
  }
}

function replaceFile(file: string, body: string): void {
  checkStoreTarget(file);
  writeFileAtomic.sync(file, body, { mode: 0o600 });
  jsonlCache.delete(file);
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  replaceFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// state.json (SPEC §2)

export interface SessionState {
  started: string;
  git_head: string | null;
  brief_digest: string | null;
  notify_watermarks: { ctx_pct: number; diff_lines: number; diff_files: number };
  /** ISO timestamp of the last touch, used only to bound the file. */
  updated?: string;
}

/** Owner-stated task for this project (SPEC §2). Captured from the first real
 *  prompt of a session or set explicitly with `/guard-task`; re-injected at the
 *  top of the brief so a compaction summary cannot silently redefine the ask. */
export interface TaskCapture {
  text: string;
  source: "prompt" | "owner";
  ts: string;
  /** Join key into the event and evidence ledgers: the session that stated the
   *  task. Without it the three ledgers could not be related to one unit of
   *  work without guessing from timestamps. */
  session?: string;
  /** Files this task actually changed, in first-touch order. The ledgers prove
   *  a file was edited; this answers "which files did THIS task touch" without
   *  replaying the event stream (which rotates away). */
  files?: string[];
}

/** Baseline that belongs to ONE pi session. Concurrent sessions in one project
 *  keep separate entries so they cannot clobber each other (SPEC §2). */
export interface GuardState {
  current_session: { id: string; started: string; git_head: string | null };
  sessions: Record<string, SessionState>;
  /** Opaque passthrough on the Python side; the extension stores digests here
   *  (e.g. the orientation digest) alongside numeric counters. */
  counters: Record<string, number | string>;
  /** Project-level task capture (absent = nothing captured yet). */
  task?: TaskCapture;
  /** Unknown top-level keys survive a load/save round trip, exactly like the
   *  Python dict-based state: a CLI/MCP save must never delete a key another
   *  surface wrote (SPEC §2). The legacy v1 flat pair is the one exception and
   *  is popped on both sides. */
  [key: string]: unknown;
}

/** Keys `loadState` owns; every other top-level key is passed through. */
const KNOWN_STATE_KEYS = new Set([
  "current_session",
  "sessions",
  "counters",
  "task",
  "brief_digest",
  "notify_watermarks",
]);

/** How many per-session baselines to retain (newest first, current always). */
export const SESSION_KEEP = 8;

export function defaultState(sessionId: string, gitHead: string | null): GuardState {
  return {
    current_session: { id: sessionId, started: new Date().toISOString(), git_head: gitHead },
    sessions: Object.create(null),
    counters: {},
  };
}

function freshSession(started: string, gitHead: string | null): SessionState {
  return {
    started,
    git_head: gitHead,
    brief_digest: null,
    notify_watermarks: { ctx_pct: 0, diff_lines: 0, diff_files: 0 },
  };
}

/** Live per-session entry of `state`, created (and touched) when absent. */
export function sessionState(state: GuardState, sessionId: string): SessionState {
  const existing = state.sessions[sessionId];
  const entry = existing ?? freshSession(state.current_session.started || "", state.current_session.git_head ?? null);
  entry.updated = new Date().toISOString();
  state.sessions[sessionId] = entry;
  return entry;
}

function numberOrZero(candidate: unknown): number {
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : 0;
}

function readWatermarks(raw: unknown): SessionState["notify_watermarks"] {
  const value =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    ctx_pct: numberOrZero(value.ctx_pct),
    diff_lines: numberOrZero(value.diff_lines),
    diff_files: numberOrZero(value.diff_files),
  };
}

function readSession(raw: unknown): SessionState | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const gitHead = value.git_head;
  return {
    started: typeof value.started === "string" ? value.started : "",
    git_head: typeof gitHead === "string" || gitHead === null ? gitHead : null,
    brief_digest: typeof value.brief_digest === "string" ? value.brief_digest : null,
    notify_watermarks: readWatermarks(value.notify_watermarks),
    updated: typeof value.updated === "string" ? value.updated : undefined,
  };
}

export const TASK_FILES_MAX = 40;

/** Parse the optional task capture; malformed legacy values are dropped rather
 *  than rendered into a brief. */
function readTask(raw: unknown): TaskCapture | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.text !== "string") return undefined;
  return {
    text: value.text,
    source: value.source === "owner" ? "owner" : "prompt",
    ts: typeof value.ts === "string" ? value.ts : "",
    ...(typeof value.session === "string" ? { session: value.session } : {}),
    ...(Array.isArray(value.files)
      ? { files: value.files.filter((file): file is string => typeof file === "string").slice(0, TASK_FILES_MAX) }
      : {}),
  };
}

export function loadState(cwd: string): GuardState | null {
  const raw = readJson<unknown>(statePath(cwd));
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const rawSession =
    value.current_session !== null &&
    typeof value.current_session === "object" &&
    !Array.isArray(value.current_session)
      ? (value.current_session as Record<string, unknown>)
      : {};
  const gitHead = rawSession.git_head;
  const sessions: Record<string, SessionState> = Object.create(null);
  if (value.sessions !== null && typeof value.sessions === "object" && !Array.isArray(value.sessions)) {
    for (const [id, entry] of Object.entries(value.sessions as Record<string, unknown>)) {
      const parsed = readSession(entry);
      if (parsed) sessions[id] = parsed;
    }
  }
  const currentId = typeof rawSession.id === "string" ? rawSession.id : "";
  // Legacy v1 files kept one digest/watermark pair at the top level; migrate it
  // into the current session's entry in memory rather than dropping it.
  if (currentId !== "" && sessions[currentId] === undefined) {
    const legacyDigest = typeof value.brief_digest === "string" ? value.brief_digest : null;
    const legacyWatermarks = readWatermarks(value.notify_watermarks);
    if (legacyDigest !== null || Object.values(legacyWatermarks).some((n) => n > 0)) {
      sessions[currentId] = {
        started: typeof rawSession.started === "string" ? rawSession.started : "",
        git_head: typeof gitHead === "string" || gitHead === null ? gitHead : null,
        brief_digest: legacyDigest,
        notify_watermarks: legacyWatermarks,
      };
    }
  }
  const rawCounters =
    value.counters !== null && typeof value.counters === "object" && !Array.isArray(value.counters)
      ? (value.counters as Record<string, unknown>)
      : {};
  const counters: Record<string, number | string> = Object.create(null);
  for (const [key, candidate] of Object.entries(rawCounters)) {
    if (typeof candidate === "string" || (typeof candidate === "number" && Number.isFinite(candidate))) {
      counters[key] = candidate;
    }
  }
  const task = readTask(value.task);
  const state: GuardState = {
    current_session: {
      id: currentId,
      started: typeof rawSession.started === "string" ? rawSession.started : "",
      git_head: typeof gitHead === "string" || gitHead === null ? gitHead : null,
    },
    sessions,
    counters,
    ...(task === undefined ? {} : { task }),
  };
  // Python's load_state copies every top-level key and save_state writes the
  // mapping back; mirroring it keeps a key written by another surface alive.
  for (const [key, candidate] of Object.entries(value)) {
    if (!KNOWN_STATE_KEYS.has(key) && key !== "__proto__") state[key] = candidate;
  }
  return state;
}

/** Persist state.json, keeping the file bounded (SESSION_KEEP entries, the
 *  current session always among them so its baseline is never pruned). */
export function saveState(cwd: string, state: GuardState): void {
  const currentId = state.current_session.id;
  const ordered = Object.entries(state.sessions).sort(([, a], [, b]) =>
    String(b.updated ?? b.started ?? "").localeCompare(String(a.updated ?? a.started ?? "")),
  );
  const reserve = currentId !== "" && state.sessions[currentId] !== undefined ? 1 : 0;
  const kept: Record<string, SessionState> = Object.create(null);
  for (const [id, entry] of ordered) {
    if (id === currentId) continue;
    if (Object.keys(kept).length >= SESSION_KEEP - reserve) break;
    kept[id] = entry;
  }
  if (reserve === 1) kept[currentId] = state.sessions[currentId];
  writeJson(statePath(cwd), { ...state, sessions: kept });
}
