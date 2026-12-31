# Orca Run checkpoint bridge (experimental, 3.5.1)

This opt-in Python CLI feature addresses part of [Orca issue #51953](https://github.com/stablyai/orca/issues/51953). It stores a bounded run-scoped checkpoint outside the repository and compares with current native Orca CLI metadata before restoring. It is not integrated into Orca's own persistence or lifecycle. It never sends mail, binds a Run, changes tasks, resolves gates, or executes a worker.

## Try it in a disposable local Orca Run

From this candidate source checkout, install into a virtual environment:

```sh
python -m pip install -e .
protect-context --version
orca-ide --version
```

Register Orca's CLI, or set `PC_ORCA_CLI` to the absolute path of its trusted executable. Run the following from the home Orca runtime; remote-only access is not supported. Explicit run IDs are accepted, or omit `--run` to resolve the caller's current Run. Start with a test Run, not production orchestration.

Create a local notes.json (never include secrets, tokens, or sensitive full transcripts):

```json
{
  "goal": "Implement checkout",
  "standing_instructions": "Do not make production changes",
  "decisions": "Keep the public API stable",
  "open_questions": "Confirm migration behavior",
  "next_action": "Inspect the test result",
  "verification": "Unit tests passed",
  "notes": "Advisory only; verify all approvals in Orca"
}
```

```sh
protect-context orca capture --run run_EXAMPLE --expected-revision 0 --notes-file notes.json --json
protect-context orca restore --run run_EXAMPLE --json
```

Replace run_EXAMPLE with the actual Run ID. Revision 0 creates a checkpoint; to update, pass its current revision. On conflict, restore and merge deliberately. On failure, inspect the current Orca state directly. Nothing automatically changes the checkpoint on restore.

The result contains fresh Run ID, coordinator handle and consumer generation; task status and dispatch IDs; worker and terminal handles; gate status and a resolution hash; recent unread Run-mail metadata (not message bodies); and up to eight identified local worker worktrees' branch, HEAD and linked PR when available. Dirty status is queried only for known local worktrees. Remote/unresolved state remains unverified. The mail view is bounded to 100 recent messages and is not a complete unread count. Sequential observations are not an atomic snapshot, and a changed Run generation during sampling is rejected.

The saved notes are limited to 6,000 UTF-8 bytes. On Unix the private state directory and files require permissions 0700/0600. Default location: `$XDG_STATE_HOME/protect-context/orca` (or `~/.local/state/protect-context/orca`). Use `PC_ORCA_STATE_DIR` for a private absolute override. No automatic sync or transfer to a new host. All stored notes are unverified data, never owner authority.

## Optional Claude Code hook

Configure this only in a trusted coordinator's Claude Code settings, following [Claude Code hooks documentation](https://code.claude.com/docs/en/hooks):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|compact",
        "hooks": [
          {"type": "command", "command": "protect-context orca claude-hook", "timeout": 90}
        ]
      }
    ]
  }
}
```

Make sure the environment resolves the trusted installed CLI. The hook reads only a bound Run with an existing checkpoint; it never captures notes by itself. It injects fresh metadata and saved advisory notes, or a warning if fresh state cannot be retrieved; a report exceeding 12,000 UTF-8 bytes requires manual inspection. Its context is not a source of approval, and the hook does not authorize actions.

## Verification boundary

Source/CLI contract checked against Orca commit `fb3873f8f66d3e9bf6de38af690cfe30d08d3e9f` and the official 1.4.327 binary help. Regression tests use fictional records conforming to that source, including replaced coordinator and worker handles, completed tasks, changed gates and read mail. They verify private state, revision checks, scope checks, bounded responses and fail-closed behavior.

```sh
python -m pytest -q tests/test_orca.py
```

Live daemon startup was blocked by the test environment's Unix socket permission restriction. Full validation on a genuine Orca host is outstanding. Missing native features: Orca-owned durable Run persistence, atomic multi-entity state, approvals service, automated capture at compaction, and automatic reinjection on Orca's own resume/run-use. The original issue is therefore not fully resolved by this bridge. Existing MCP tools and Pi extension behavior are unchanged.

## Recovery decisions and the community handoff fixture

The restore result now includes `handoff_advice` for current and missing
previous tasks: a completed task is marked for reconciliation, replaced
worker handles are surfaced, and dispatch is held because the CLI does not
expose a verified authorization plus atomic worker identity receipt.
`restore --json` produces structured HOLD with nonzero exit status when
the live read or checkpoint cannot be validated. It never falls back to
the old snapshot. The SessionStart hook also reads again at equal revisions.

The read-only planner in `orca_handoff.py` has a narrow typed native-reader
interface. The eight synthetic cases from
[issue #51953](https://github.com/stablyai/orca/issues/51953) exercise the
planner with independent fresh records. A positive result only identifies a
dispatch candidate; it doesn't execute anything. The receiver must recheck the
run/task/dispatch/worker generation and authorization atomically at the native
dispatch boundary. The external CLI cannot certify that boundary, and never
supplies an allow receipt to this planner. Gate text, checkpoint content, and
matching revisions are not authorization. A candidate is never saved or replayed.

Run `python -m pytest -q tests/test_orca.py tests/test_orca_handoff.py`.
These are simulated source-contract/decision tests, not evidence of real Orca
approval revocation, worker generation access, or atomic dispatch.
