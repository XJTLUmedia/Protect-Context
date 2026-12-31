"""Reproduce the community fixture against the planner and external CLI.

Run from the source checkout with PYTHONPATH=src, or from a test environment
with the installed wheel. No real Orca commands are executed.
"""
from dataclasses import asdict, replace
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from protect_context.orca_handoff import LiveTask, plan_handoff

base = LiveTask("run_R1", "T1", "open", "h1", "d1", 1, "allow", 7)
cases = [
    ("unchanged", base),
    ("replacement", replace(base, worker_handle="h2", worker_generation=2, revision=8)),
    ("completion", replace(base, task_state="done")),
    ("revocation", replace(base, approval="revoked")),
    ("combined", replace(base, worker_handle="h2", worker_generation=2, revision=8,
                         task_state="done", approval="revoked")),
    ("unavailable", None),
    ("reused_dispatch_id", replace(base, worker_generation=2)),
    ("same_revision_completion", replace(base, task_state="done")),
]

mock = r'''
import json, os, sys
from pathlib import Path
state = json.loads(Path(os.environ["ORCA_FIXTURE"]).read_text())
if state is None:
    sys.exit(9)
run = state["run_id"]
task = state["task_id"]
handle = state["worker_handle"]
args = sys.argv[1:]
assert args[-4:] == ["--environment", "local", "--json", "--full"]
args = args[:-4]
if args == ["orchestration", "run-show", "--id", run]:
    result = {"run":{"id":run,"created_at":"synthetic","consumer_generation":1,
                     "coordinator_handle":"coordinator","legacy":0}}
elif args == ["orchestration", "task-list", "--run", run, "--brief"]:
    result = {"runId":run,"count":1,"tasks":[{"id":task,"run_id":run,
               "status":"completed" if state["task_state"] == "done" else "dispatched",
               "dispatch_id":state["dispatch_id"],"assignee_handle":handle}]}
elif args == ["orchestration", "worker-list", "--run", run, "--include-remote", "--limit", "100"]:
    result = {"scope":{"run":run},"page":{"hasMore":False,"total":1},
              "workers":[{"runId":run,"dispatchId":state["dispatch_id"],"taskId":task,
                          "agentTerminalHandle":handle,"workerState":"running",
                          "dispatchStatus":"active"}]}
elif args == ["orchestration", "gate-list", "--run", run]:
    # Deliberately do not encode user approval in a gate.
    result = {"runId":run,"count":0,"gates":[]}
elif args == ["orchestration", "inbox", "--run", run, "--terminal", "run:"+run, "--limit", "100"]:
    result = {"count":0,"messages":[]}
else:
    raise AssertionError(args)
print(json.dumps({"ok":True,"result":result}))
'''

with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    binary = root / "mock-orca"
    binary.write_text("#!" + sys.executable + "\n" + mock)
    binary.chmod(0o700)
    fixture = root / "live.json"
    fixture.write_text(json.dumps(asdict(base)))
    notes = root / "notes.json"
    notes.write_text(json.dumps({"next_action":"Old checkpoint mentions h1 and approval allow; advisory only"}))
    env = dict(os.environ, PC_ORCA_CLI=str(binary), PC_ORCA_STATE_DIR=str(root/"state"),
               ORCA_FIXTURE=str(fixture))
    def cli(*args):
        p = subprocess.run([sys.executable,"-m","protect_context.cli","orca",*args],
                           env=env, capture_output=True, text=True, check=False)
        return p.returncode, json.loads(p.stdout)
    for rev in range(7):
        status, result = cli("capture","--run",base.run_id,"--expected-revision",str(rev),
                             "--notes-file",str(notes),"--json")
        assert status == 0 and result["revision"] == rev + 1
    outputs = []
    for name, state in cases:
        fixture.write_text(json.dumps(asdict(state) if state else None))
        code, report = cli("restore","--run",base.run_id,"--json")
        result = report["handoff_advice"][0] if code == 0 else report
        assert result["decision"] == "HOLD" and result["executed"] is False
        assert code == (0 if state else 2)
        if state and state.task_state == "done":
            assert result["reconcile"] is True
        if state and state.worker_handle == "h2":
            assert result["observed_worker_handle"] == "h2" and result["worker_handle_changed"]
        outputs.append({"case":name, "synthetic_native_reader":plan_handoff(
            base.run_id,base.task_id,lambda *_: state),
            "external_cli_exit":code, "external_cli":result})
    print(json.dumps({"fixture_only":True,"actual_dispatch_count":0,"cases":outputs},indent=2))
