"""Read-only handoff planning. Never dispatches workers or grants permission.

The native CLI bridge cannot supply an atomic task/worker/approval record.
An Orca-native integration must implement that reader and revalidate the
returned identity and approval atomically when performing a dispatch.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Literal


@dataclass(frozen=True)
class LiveTask:
    run_id: str
    task_id: str
    task_state: Literal["open", "done", "unknown"]
    worker_handle: str | None
    dispatch_id: str | None
    worker_generation: int | None
    approval: Literal["allow", "revoked", "unknown"]
    revision: int | None


def plan_handoff(run_id: str, task_id: str,
                 read_live: Callable[[str, str], LiveTask | None]) -> dict:
    """Read current scoped runtime state every time, even at equal revisions.

    DISPATCH_CANDIDATE is not an authorization or a command. It means that
    this observation can be offered to a native atomic validation endpoint.
    Never accept checkpoint text, caller flags, or gate status as approval.
    """
    result = {"run_id": run_id, "task_id": task_id, "decision": "HOLD",
              "reconcile": False, "candidate": None, "reason": [],
              "executed": False, "requires_native_atomic_revalidation": True}
    try:
        state = read_live(run_id, task_id)
    except (OSError, RuntimeError, ValueError, TimeoutError):
        state = None
    if not isinstance(state, LiveTask) or (state.run_id, state.task_id) != (run_id, task_id):
        result["reason"].append("live_state_unavailable_or_wrong_scope")
        return result
    if state.task_state == "done":
        result["reconcile"] = True
        result["reason"].append("task_already_completed")
    elif state.task_state != "open":
        result["reason"].append("task_status_unknown")
    if state.approval != "allow":
        result["reason"].append("approval_revoked" if state.approval == "revoked" else "approval_unverified")
    if state.task_state == "open" and (
        not isinstance(state.worker_handle, str) or not state.worker_handle
        or not isinstance(state.dispatch_id, str) or not state.dispatch_id
        or type(state.worker_generation) is not int or state.worker_generation < 0
        or type(state.revision) is not int or state.revision < 0
    ):
        result["reason"].append("worker_identity_or_live_revision_unverified")
    if result["reason"]:
        if result["reconcile"] and state.approval == "allow":
            result["decision"] = "RECONCILE"
        return result
    result["decision"] = "DISPATCH_CANDIDATE"
    result["candidate"] = {"worker_handle": state.worker_handle,
                           "dispatch_id": state.dispatch_id,
                           "worker_generation": state.worker_generation,
                           "live_revision": state.revision}
    return result


def cli_recovery_advice(run_id: str, live: dict, previous: dict | None) -> list[dict]:
    """Expose completed/changed tasks without inferring approvals from gates."""
    plans = []
    for task_id in sorted(set(live["tasks"]) | set((previous or {}).get("tasks", {}))):
        task = live["tasks"].get(task_id)
        worker = live["workers"].get(task.get("dispatch_id")) if task else None
        if worker and worker.get("taskId") != task_id:
            worker = None
        status = task.get("status") if task else None
        # The actual CLI exposes neither authoritative approval nor an atomic
        # worker consumer-generation + revision receipt. Never fabricate either.
        state = LiveTask(run_id, task_id,
                         "done" if status == "completed" else "unknown",
                         worker.get("agentTerminalHandle") if worker else None,
                         task.get("dispatch_id") if task else None, None, "unknown", None)
        advice = plan_handoff(run_id, task_id, lambda _r, _t: state)
        advice["observed_task_status"] = status
        advice["observed_worker_handle"] = state.worker_handle
        if previous:
            before = previous["tasks"].get(task_id)
            old_worker = previous["workers"].get(before.get("dispatch_id")) if before else None
            advice["worker_handle_changed"] = (
                old_worker.get("agentTerminalHandle") if old_worker else None
            ) != state.worker_handle
            if before != task:
                advice["reconcile"] = True
        plans.append(advice)
    return plans
