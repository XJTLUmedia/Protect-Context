"""Typer entry point. Parsing delegates to Typer, dispatch to the common CLI."""

from __future__ import annotations

from argparse import Namespace
from typing import Annotated

import typer

from . import __version__, cli, journal, recall

app = typer.Typer(
    add_completion=False,
    no_args_is_help=True,
    help="Local protect-context guardrails",
)


def _run(handler, **kwargs: object) -> None:
    """Call an argparse-shaped handler and turn its code into a typer exit."""
    raise typer.Exit(code=cli.dispatch(Namespace(func=handler, **kwargs)))


def _version(value: bool) -> None:
    if value:
        typer.echo(__version__)
        raise typer.Exit()


@app.callback()
def options(
    version: Annotated[bool, typer.Option("--version", callback=_version, is_eager=True)] = False,
) -> None:
    """Local guardrails for the current project."""


@app.command()
def init() -> None:
    """create .agent-guard/ with default config + seed contract"""
    _run(cli.cmd_init)


@app.command()
def status() -> None:
    """compact status dashboard"""
    _run(cli.cmd_status)


@app.command(context_settings={"allow_interspersed_args": False, "ignore_unknown_options": True})
def verify(
    command: Annotated[list[str], typer.Argument(help="command followed by its arguments")],
    timeout_s: Annotated[int, typer.Option("--timeout", help="seconds, before the command")] = 180,
) -> None:
    """Run a command and record its result as evidence."""
    _run(cli.cmd_verify, command=command, timeout_s=timeout_s)


@app.command()
def evidence(
    limit: int = typer.Option(journal.READ_LIMIT_DEFAULT, "--limit"),
    evidence_id: str | None = typer.Option(None, "--id", help="exact evidence id (ev-NNNN)"),
) -> None:
    """list the recent evidence window, or one run by id"""
    _run(cli.cmd_evidence, limit=limit, evidence_id=evidence_id)


@app.command()
def note(
    kind: str = typer.Argument(..., metavar="TYPE", help="decision|correction|risk|note"),
    text: str = typer.Argument(..., help="the journal entry"),
    tags: str = typer.Option("", "--tags", help="comma-separated tags"),
    check: str = typer.Option("", "--check", help="one correction check for explicit execution"),
) -> None:
    """journal entry: decision|correction|risk|note TEXT"""
    _run(cli.cmd_note, type=kind, text=text, tags=tags, check=check)


@app.command("journal")
def journal_(
    limit: int = typer.Option(journal.READ_LIMIT_DEFAULT, "--limit"),
    kind: str | None = typer.Option(None, "--type"),
) -> None:
    """read recent journal entries"""
    _run(cli.cmd_journal, limit=limit, type=kind)


@app.command()
def intent(limit: int = typer.Option(journal.READ_LIMIT_DEFAULT, "--limit")) -> None:
    """owner wants, needs, preferences and corrections"""
    _run(cli.cmd_intent, limit=limit)


@app.command()
def brief(
    limit: int = typer.Option(20, "--limit"),
    run_checks: bool = typer.Option(False, "--run-checks", help="execute reviewed owner checks in this project"),
) -> None:
    """Show the compact context brief."""
    _run(cli.cmd_brief, limit=limit, run_checks=run_checks)


@app.command("recall")
def recall_(
    query: str = typer.Argument("", help="search retained journal, events and evidence"),
    kind: str | None = typer.Option(None, "--type"),
    tag: Annotated[list[str] | None, typer.Option("--tag", "--tags", help="repeatable or comma-separated")] = None,
    cmd: str | None = typer.Option(None, "--cmd"),
    evidence_id: str | None = typer.Option(None, "--evidence-id"),
    limit: int = typer.Option(recall.LIMIT_DEFAULT, "--limit"),
) -> None:
    """Search local history."""
    _run(cli.cmd_recall, query=query, type=kind, tag=tag, cmd=cmd, limit=limit, evidence_id=evidence_id)


@app.command()
def loops() -> None:
    """failing-command streaks"""
    _run(cli.cmd_loops)


@app.command()
def diff(baseline: str | None = typer.Option(None, "--baseline")) -> None:
    """diff audit vs HEAD (or --baseline ref)"""
    _run(cli.cmd_diff, baseline=baseline)


@app.command()
def preflight() -> None:
    """tool presence/versions + git repo check"""
    _run(cli.cmd_preflight)


@app.command()
def budget(limit: int = typer.Option(5, "--limit", help="top tools to display (0–5)")) -> None:
    """session tool-output budget"""
    _run(cli.cmd_budget, limit=limit)


@app.command()
def orientation() -> None:
    """bounded repo tree, languages, and conventions"""
    _run(cli.cmd_orientation)


@app.command()
def mcp() -> None:
    """serve the MCP tools on stdio (terminal session)"""
    _run(cli.cmd_mcp)


contract_app = typer.Typer(no_args_is_help=True, help="Manage project and personal constraints.")
app.add_typer(contract_app, name="contract")


@contract_app.command("list")
def contract_list() -> None:
    """Show all active constraints."""
    _run(cli.cmd_contract, action="list")


@contract_app.command("add")
def contract_add(
    text: str,
    global_scope: bool = typer.Option(False, "--global", help="apply to every project"),
) -> None:
    """Add an owner constraint."""
    _run(cli.cmd_contract, action="add", text=text, global_scope=global_scope)


@contract_app.command("remove")
def contract_remove(
    constraint_id: Annotated[str, typer.Argument(metavar="ID")],
    global_scope: bool = typer.Option(False, "--global", help="remove from the personal layer"),
) -> None:
    """Remove a constraint by ID."""
    _run(cli.cmd_contract, action="remove", id=constraint_id, global_scope=global_scope)


if __name__ == "__main__":
    app()


__all__ = ["app"]
