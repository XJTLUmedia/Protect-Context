#!/usr/bin/env python3
"""Fail before publishing inconsistent npm, PyPI, or MCP registry versions."""
from __future__ import annotations
import ast
import json
from pathlib import Path
import tomllib

ROOT = Path(__file__).resolve().parents[1]

def load(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))

def check():
    package, lock, registry = (load(p) for p in ("package.json", "package-lock.json", "server.json"))
    python = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    init = ast.parse((ROOT / "src/protect_context/__init__.py").read_text())
    runtime_version = next(ast.literal_eval(n.value) for n in init.body if isinstance(n, ast.Assign)
                           and any(isinstance(t, ast.Name) and t.id == "__version__" for t in n.targets))
    versions = {
        "npm manifest": package["version"],
        "npm lock": lock["version"],
        "npm root lock": lock["packages"][""]["version"],
        "Python manifest": python["version"],
        "Python runtime": runtime_version,
        "MCP registry": registry["version"],
    }
    for entry in registry.get("packages", []):
        versions[f"MCP package {entry['identifier']}"] = entry["version"]
    if len(set(versions.values())) != 1:
        raise SystemExit("Release version mismatch:\n" + "\n".join(f"{k}: {v}" for k, v in versions.items()))
    print("Release versions agree:", package["version"], f"({len(versions)} checks)")

if __name__ == "__main__":
    check()
