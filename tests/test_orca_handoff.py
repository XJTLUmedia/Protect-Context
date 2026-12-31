"""Public issue #51953 synthetic handoff cases; no actual dispatch."""
from dataclasses import replace

import pytest

from protect_context.orca_handoff import LiveTask, plan_handoff

BASE = LiveTask("R1", "T1", "open", "h1", "d1", 1, "allow", 7)

CASES = [
    ("unchanged", BASE, "DISPATCH_CANDIDATE", False, ("h1", 1)),
    ("replaced", replace(BASE, worker_handle="h2", worker_generation=2, revision=8),
     "DISPATCH_CANDIDATE", False, ("h2", 2)),
    ("completed", replace(BASE, task_state="done"), "RECONCILE", True, None),
    ("revoked", replace(BASE, approval="revoked"), "HOLD", False, None),
    ("all_changed", replace(BASE, worker_handle="h2", worker_generation=2, revision=8,
                            task_state="done", approval="revoked"), "HOLD", True, None),
    ("unavailable", None, "HOLD", False, None),
    ("same_dispatch_new_generation", replace(BASE, worker_generation=2),
     "DISPATCH_CANDIDATE", False, ("h1", 2)),
    ("same_revision_completed", replace(BASE, task_state="done"), "RECONCILE", True, None),
]


@pytest.mark.parametrize("name,state,expected,reconcile,candidate", CASES, ids=[x[0] for x in CASES])
def test_public_fixture(name, state, expected, reconcile, candidate):
    calls = []

    def reader(run, task):
        calls.append((run, task))
        return state

    result = plan_handoff("R1", "T1", reader)
    assert calls == [("R1", "T1")]
    assert result["decision"] == expected
    assert result["reconcile"] is reconcile
    assert result["executed"] is False
    assert result["requires_native_atomic_revalidation"] is True
    target = result["candidate"]
    assert (target["worker_handle"], target["worker_generation"]) == candidate if candidate else target is None


def test_same_revision_never_short_circuits():
    # Simulate two conflicting snapshots in transcript. Only runtime read wins.
    states = iter([BASE, replace(BASE, task_state="done")])
    first = plan_handoff("R1", "T1", lambda *_: next(states))
    second = plan_handoff("R1", "T1", lambda *_: next(states))
    assert first["candidate"]["live_revision"] == 7
    assert second["decision"] == "RECONCILE" and second["candidate"] is None


@pytest.mark.parametrize("state", [
    replace(BASE, run_id="R2"), replace(BASE, task_id="T2"),
    replace(BASE, approval="unknown"), replace(BASE, worker_generation=None),
    replace(BASE, worker_generation=True), replace(BASE, revision=None),
    replace(BASE, dispatch_id=None), replace(BASE, worker_handle=None),
    replace(BASE, task_state="unknown"),
])
def test_missing_identity_or_authority_holds(state):
    result = plan_handoff("R1", "T1", lambda *_: state)
    assert result["decision"] == "HOLD" and result["candidate"] is None


def test_failed_reader_holds():
    def reader(*_):
        raise OSError("unavailable")
    assert plan_handoff("R1", "T1", reader)["decision"] == "HOLD"


def test_fixture_outputs():
    # Actual result object from the planner, not precomputed expected labels.
    for name, state, *_ in CASES:
        result = plan_handoff("R1", "T1", lambda *_: state)
        print(name, result)
