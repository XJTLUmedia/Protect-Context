// @ts-check
/** Shared by the Pi extension and the plain Node executable in the npm package. */
import { lstatSync } from "node:fs";
import { basename, dirname, join, parse } from "node:path";

export const STORE_DIR_NAME = ".agent-guard";
export const PROJECT_RETENTION = Object.freeze({ bytes: 4_194_304, segments: 6 });
// Standalone JSONL exports retain the v1 window. A regular metadata file is
// sufficient to identify a project. No new marker or automatic migration.
export const LEDGER_MAX_BYTES = 1_048_576;
export const LEDGER_SEGMENTS = 3;
const standalone = Object.freeze({ bytes: LEDGER_MAX_BYTES, segments: LEDGER_SEGMENTS });

/** @param {string} file */
export function retentionFor(file) {
  const dir = dirname(file);
  const project = basename(dir) === STORE_DIR_NAME &&
    ["config.json", "state.json", "contract.json"].some((name) => regularFile(join(dir, name)));
  return project ? PROJECT_RETENTION : standalone;
}

/** @param {string} dir */
export function linkedStore(dir) {
  return basename(dir) === STORE_DIR_NAME && lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/** @param {string} file */
export function regularFile(file) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  return st?.isFile() && st.nlink === 1;
}

/** @param {string} file @param {number} index */
export function segmentPath(file, index) {
  const { dir, name, ext } = parse(file);
  return join(dir, `${name}.${index}${ext}`);
}

/** All regular segments, oldest to newest, ending with the live file.
 * @param {string} file */
export function ledgerFiles(file) {
  /** @type {string[]} */
  const files = [];
  if (linkedStore(dirname(file))) return files;
  for (let i = retentionFor(file).segments; i >= 1; i--) {
    const segment = segmentPath(file, i);
    if (regularFile(segment)) files.push(segment);
  }
  if (regularFile(file)) files.push(file);
  return files;
}

/** A damaged row or a JSON primitive must not obscure later records.
 * @param {string} line
 * @returns {Record<string, unknown> | null} */
export function parseLedgerLine(line) {
  if (!line.trim()) return null;
  try {
    const row = JSON.parse(line);
    return row && typeof row === "object" && !Array.isArray(row) ? row : null;
  } catch {
    return null;
  }
}
