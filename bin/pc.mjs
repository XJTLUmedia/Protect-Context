#!/usr/bin/env node
/** Read-only Node front door to the shared project store. */
import boxen from "boxen";
import { Command, InvalidArgumentError } from "commander";
import Table from "cli-table3";
import { globIterateSync } from "glob";
import { Minimatch } from "minimatch";
import ora from "ora";
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { ledgerFiles, linkedStore, parseLedgerLine, STORE_DIR_NAME } from "../extension/lib/ledger.mjs";

const store = join(process.cwd(), STORE_DIR_NAME);

function printTable(text) {
  console.log(process.stdout.isTTY && !process.env.NO_COLOR ? text : stripVTControlCharacters(text));
}
const JournalRow = z.object({
  id: z.string().optional(),
  ts: z.string().optional(),
  type: z.string().optional(),
  text: z.string().trim().min(1),
  tags: z.array(z.string()).optional(),
});

function display(text, limit) {
  const safe = stripVTControlCharacters(text.slice(0, 4 * limit))
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(safe);
  if (chars.length <= limit && text.length <= 4 * limit) return safe;
  return chars.slice(0, limit - 1).join("") + "…";
}

function countArg(max) {
  return (raw) => {
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) {
      throw new InvalidArgumentError(`Expected a whole number from 1 to ${max}.`);
    }
    return Number(raw);
  };
}

async function withProgress(label, read) {
  const spinner = process.stderr.isTTY ? ora(label).start() : undefined;
  try {
    return await read();
  } finally {
    spinner?.stop();
  }
}

/** Stream records so a status count never retains an entire ledger in memory. */
async function* records(name) {
  if (linkedStore(store)) throw new Error("Refusing to follow a linked project store.");
  for (const file of ledgerFiles(join(store, name))) {
    const handle = await open(file, "r");
    try {
      for await (const line of handle.readLines({ crlfDelay: Infinity })) {
        const row = parseLedgerLine(line);
        if (row) yield row;
      }
    } finally {
      await handle.close();
    }
  }
}

const program = new Command()
  .name("pc")
  .description("Read the protect-context store (.agent-guard/) from Node")
  .version("3.4.1");

program
  .command("journal")
  .description("show the most recent journal entries")
  .option("-n, --tail <count>", "how many entries (1–20)", countArg(20), 5)
  .action(async ({ tail }) => {
    const rows = await withProgress("reading journal", async () => {
      const recent = [];
      for await (const row of records("journal.jsonl")) {
        const parsed = JournalRow.safeParse(row);
        if (!parsed.success) continue;
        const { id, ts, type, text, tags } = parsed.data;
        const agent = tags?.some((tag) => tag.trim().toLowerCase() === "agent");
        recent.push([
          display(id ?? "—", 20), display(ts ?? "?", 32), display(type ?? "?", 16),
          (agent ? "[agent] " : "") + display(text, 500),
        ]);
        if (recent.length > tail) recent.shift();
      }
      return recent;
    });
    if (rows.length === 0) {
      console.log("journal: no entries yet");
      return;
    }
    const table = new Table({ head: ["id", "ts", "type", "text"], wordWrap: true, colWidths: [13, 28, 13, 72] });
    table.push(...rows);
    printTable(table.toString());
  });

program
  .command("files <pattern>")
  .description("match regular files inside the project, excluding .git, vendor and node_modules")
  .option("-l, --limit <count>", "maximum hits (1–1000)", countArg(1000), 20)
  .action(async (pattern, { limit }) => {
    if (!pattern || pattern.length > 1024 || isAbsolute(pattern) || win32.isAbsolute(pattern)
        || pattern.split(/[\\/]/).includes("..")) {
      throw new Error("Use a project-relative pattern of 1–1024 characters without parent traversal.");
    }
    // The walker receives a fixed relative pattern. User input can only filter
    // paths found under cwd, even when braces expand to an absolute path.
    const matcher = new Minimatch(pattern.replace(/^(?:\.\/)+/, ""), {
      nonegate: true, nocomment: true, braceExpandMax: 1024, nocase: process.platform === "win32",
    });
    const ignore = new Set([".git", "node_modules", "vendor"]);
    const hits = await withProgress("matching project files", () => {
      const found = [];
      const entries = globIterateSync("**/*", {
        nodir: true, dot: true, follow: false, withFileTypes: true,
        ignore: {
          childrenIgnored: (p) => p.isSymbolicLink() || ignore.has(p.name)
            || (p.relativePosix() !== "" && !matcher.match(p.relativePosix(), true)),
        },
      });
      for (const file of entries) {
        const path = file.relativePosix();
        if (!file.isFile() || !matcher.match(path)) continue;
        found.push(display(path, 1024));
        if (found.length > limit) break;
      }
      return found;
    });
    for (const hit of hits.slice(0, limit)) console.log(hit);
    if (hits.length > limit) console.log("… more matches (raise --limit)");
  });

program
  .command("status")
  .description("count retained object rows across all ledger segments")
  .action(async () => {
    if (!existsSync(store)) {
      console.log(`status: no store at ${STORE_DIR_NAME}/ (run the Python CLI once)`);
      return;
    }
    const table = new Table({ head: ["ledger", "rows"] });
    await withProgress("reading store", async () => {
      for (const name of ["events.jsonl", "journal.jsonl", "verify_runs.jsonl"]) {
        let count = 0;
        for await (const _ of records(name)) count++;
        table.push([name, count]);
      }
    });
    printTable(boxen(table.toString(), { padding: 1, borderStyle: "round", title: "protect-context store" }));
  });

try {
  await program.parseAsync();
} catch (error) {
  program.error(`pc: ${display(error.message ?? String(error), 240)}`);
}
