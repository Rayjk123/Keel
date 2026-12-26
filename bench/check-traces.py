#!/usr/bin/env python3
"""Validate traces from TB 2.0 study trace-check runs.

For each task / arm pair found under runs/tb20-study/, check:
  1. serving_provider appears in model.ended events (should be "Ionstream" for DeepSeek via OpenRouter)
  2. features in run.started differ across arms as expected:
       B    (default):              context_management=true, skills_support=false
       bare (all switchable off):   context_management=false, skills_support=false
       C    (no context mgmt):      context_management=false, skills_support=false (but profile is -no-cm)
  3. skills_support=false in all three arms
"""

import json, os, sys

BASE = os.path.join(os.path.dirname(__file__), "..", "runs", "tb20-study",
                    "openrouter-deepseek-deepseek-v4.1-flash-1214", "terminal-bench-2.0")

def find_trace_files(task_dir):
    """Find all events.jsonl under task_dir."""
    for root, dirs, files in os.walk(task_dir):
        for f in files:
            if f == "events.jsonl":
                yield os.path.join(root, f)

def read_events(path):
    events = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                events.append(json.loads(line))
    return events

def check_trace(trace_path, arm):
    events = read_events(trace_path)
    by_name = {}
    for ev in events:
        name = ev.get("name")
        if name not in by_name:
            by_name[name] = ev

    issues = []
    info = {}

    # Check run.started features
    if "run.started" in by_name:
        features = by_name["run.started"]["data"].get("features", {})
        info["features"] = features
        # skills_support must be false in all study arms
        if features.get("skills_support", False):
            issues.append(f"FAIL: skills_support=true in arm {arm} (should be false for study)")
        else:
            info["skills_ok"] = True
        # context_management check by arm
        cm = features.get("context_management", False)
        info["context_management"] = cm
        if arm == "B" and not cm:
            issues.append(f"FAIL: arm B should have context_management=true")
        if arm in ("bare", "C") and cm:
            issues.append(f"FAIL: arm {arm} should have context_management=false")

        # bare turns off extra features that C keeps on; check at least one
        # (bare: only native_tools+streaming; C: all except context_management)
        loop_det = features.get("loop_detection", False)
        reasoning = features.get("reasoning_replay", False)
        info["loop_detection"] = loop_det
        info["reasoning_replay"] = reasoning
        if arm == "bare" and loop_det:
            issues.append(f"FAIL: arm bare should have loop_detection=false")
        if arm == "bare" and reasoning:
            issues.append(f"FAIL: arm bare should have reasoning_replay=false")
        if arm == "C" and not loop_det:
            issues.append(f"FAIL: arm C should have loop_detection=true")
        if arm == "C" and not reasoning:
            issues.append(f"FAIL: arm C should have reasoning_replay=true")

    # Check serving_provider in model.ended events
    providers = []
    for ev in events:
        if ev.get("name") == "model.ended":
            p = ev.get("data", {}).get("serving_provider")
            if p:
                providers.append(p)
    info["serving_providers"] = list(set(providers))
    if not providers:
        issues.append(f"WARN: no serving_provider found in model.ended events")

    return issues, info

def main():
    if not os.path.isdir(BASE):
        print(f"No results dir yet: {BASE}")
        sys.exit(0)

    tasks = [d for d in os.listdir(BASE) if os.path.isdir(os.path.join(BASE, d))]
    if not tasks:
        print("No task results found.")
        sys.exit(0)

    all_ok = True
    for task in sorted(tasks):
        task_dir = os.path.join(BASE, task)
        arms = [d for d in os.listdir(task_dir) if os.path.isdir(os.path.join(task_dir, d))]
        for arm in sorted(arms):
            arm_dir = os.path.join(task_dir, arm)
            traces = list(find_trace_files(arm_dir))
            if not traces:
                print(f"  {task}/{arm}: no trace files")
                continue
            for trace_path in traces:
                issues, info = check_trace(trace_path, arm)
                status = "PASS" if not issues else "FAIL"
                cm = info.get("context_management", "?")
                sk = info.get("skills_ok", False)
                pvs = info.get("serving_providers", [])
                ld = info.get("loop_detection", "?")
                rr = info.get("reasoning_replay", "?")
                print(f"  [{status}] {task}/{arm}: cm={cm}, ld={ld}, rr={rr}, skills_off={sk}, providers={pvs}")
                for issue in issues:
                    print(f"    {issue}")
                    all_ok = False

    if all_ok:
        print("\nAll trace checks PASSED.")
    else:
        print("\nSome trace checks FAILED — see above.")
        sys.exit(1)

if __name__ == "__main__":
    main()
