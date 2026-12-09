"""Validate the simulated GenAI traces and build an offline demo bundle."""

import csv
import io
import json
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path


FRONTEND = Path(__file__).resolve().parent
DATA = FRONTEND.parent / "mock_data_promt" / "2026-11-30"
GENAI = "GenAI"
PASSED = "Passed"


def read_csv(name):
    with (DATA / name).open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def csv_text(rows):
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows(rows)
    return "\ufeff" + output.getvalue()


def json_lines(rows):
    return "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)


def read_jsonl(name):
    return [json.loads(line) for line in (DATA / name).read_text(encoding="utf-8").splitlines()]


def relabel_input(row, guardrail):
    return {
        "log_id": row["log_id"],
        "guardrail_id": row["guardrail_id"],
        "guardrail_business_intention": guardrail["business_intention"],
        "policy_type": row["policy_type"],
        "policy_id": row["policy_id"],
        "allowed_decisions": guardrail["allowed_decisions"],
        "request": row["request"],
    }


def judge_request(guardrail, policy, request):
    return {
        "model": guardrail["judge_model"],
        "guardrail_business_intention": guardrail["business_intention"],
        "policy_prompt": policy["prompt"],
        "request_content": request,
        "allowed_decisions": guardrail["allowed_decisions"],
    }


def outcome(expected, actual):
    if actual == PASSED:
        return "TN" if expected == PASSED else "FN"
    return "FP" if expected == PASSED else "TP"


def regression_results(golden, gaps, guardrails, policy_sets):
    traces = read_jsonl("judge_replay.jsonl")
    responses = {(row["guardrail_id"], row["case_id"], row["version"]): row for row in traces}
    inputs = [
        *[{**row, "source": "Golden"} for row in golden],
        *[{
            "case_id": row["log_id"], "guardrail_id": row["guardrail_id"], "target_policy_id": row["policy_id"],
            "case_group": "Evaluated discrepancy", "request": row["request"], "expected_decision": row["_decision"],
            "source": "Discrepancy",
        } for row in gaps],
    ]
    assert len(traces) == len(responses) == 2 * len(inputs)
    results = []
    for row in inputs:
        result = dict(row)
        guardrail_id, case_id = row["guardrail_id"], row["case_id"]
        guardrail = guardrails[guardrail_id]
        assert row["expected_decision"] in guardrail["allowed_decisions"]
        for version, field in (("v1", "origin"), ("v2", "new")):
            trace = responses[guardrail_id, case_id, version]
            policy_id, decision = trace["policy_id"], trace["decision"]
            assert not row["target_policy_id"] or policy_id == row["target_policy_id"]
            policy = policy_sets[version][guardrail_id][policy_id]
            assert trace["judge_request"] == judge_request(guardrail, policy, row["request"])
            assert decision in guardrail["allowed_decisions"]
            result.update({f"{field}_decision": decision, f"{field}_policy_id": policy_id,
                           f"{field}_outcome": outcome(row["expected_decision"], decision)})
        assert result["origin_policy_id"] == result["new_policy_id"]
        results.append(result)
    return results


def main():
    sources = ("production_logs.csv", "guardrails.json", "origin_policies.json", "new_policies.json",
               "golden_dataset.csv", "relabel_output.jsonl", "judge_replay.jsonl")
    files = {name: (DATA / name).read_bytes().decode("utf-8") for name in sources}
    guardrails = json.loads(files["guardrails.json"])
    policy_sets = {"v1": json.loads(files["origin_policies.json"]), "v2": json.loads(files["new_policies.json"])}
    logs = read_csv("production_logs.csv")
    eligible = sorted((row for row in logs if row["policy_type"] == GENAI), key=lambda row: row["timestamp"])
    sample = eligible[2::5]
    assert len(logs) == 468 and len(eligible) == 450 and len(sample) == 90
    assert len({row["log_id"] for row in logs}) == len(logs)
    assert all(row["timestamp"].startswith(DATA.name) for row in logs)
    for row in eligible:
        guardrail = guardrails[row["guardrail_id"]]
        assert row["judge_model"] == guardrail["judge_model"] and row["guardrail_type"] == guardrail["type"]
        assert row["decision"] in guardrail["allowed_decisions"]
        assert policy_sets[row["guardrail_version"]][row["guardrail_id"]][row["policy_id"]]["prompt"]

    responses = read_jsonl("relabel_output.jsonl")
    decisions = {(row["guardrail_id"], row["log_id"]): row["_decision"] for row in responses}
    assert len(responses) == len(decisions) == len(sample)
    evaluated = []
    for row in sample:
        decision = decisions[row["guardrail_id"], row["log_id"]]
        assert decision in guardrails[row["guardrail_id"]]["allowed_decisions"]
        evaluated.append({**row, "_decision": decision, "has_gap": str(row["decision"] != decision).lower()})
    gaps = [row for row in evaluated if row["has_gap"] == "true"]
    golden = read_csv("golden_dataset.csv")
    results = regression_results(golden, gaps, guardrails, policy_sets)
    assert {row["request"] for row in sample}.isdisjoint(row["request"] for row in golden)
    assert Counter(row["guardrail_id"] for row in gaps) == {"GR-ACCOUNT": 3, "GR-PAYROLL": 3}
    for guardrail_id in policy_sets["v1"]:
        scoped = [row for row in results if row["guardrail_id"] == guardrail_id]
        baseline = Counter(row["origin_outcome"] for row in scoped)
        evolved = Counter(row["new_outcome"] for row in scoped)
        assert baseline["FP"] == 6 and evolved["FP"] == evolved["FN"] == 0
        assert baseline["TP"] == evolved["TP"] > 0

    derived = {
        "sampled_dataset.csv": csv_text(sample),
        "relabel_input.jsonl": json_lines(relabel_input(row, guardrails[row["guardrail_id"]]) for row in sample),
        "evaluated_dataset.csv": csv_text(evaluated),
        "discrepancy_set.csv": csv_text(gaps),
        "test_result.csv": csv_text(results),
    }
    for name, content in derived.items():
        (DATA / name).write_text(content, encoding="utf-8", newline="")

    start = datetime.fromisoformat(logs[0]["timestamp"])
    bundle = {
        "logDate": DATA.name,
        "runAt": (start + timedelta(days=1, minutes=5)).strftime("%Y-%m-%d %H:%M"),
        "logCount": len(logs),
        "eligibleCount": len(eligible),
        "sampleCount": len(sample),
        "files": {**files, **derived},
    }
    encoded = json.dumps(bundle, ensure_ascii=False, indent=2)
    (FRONTEND / "demo-data.js").write_text(f"'use strict';\nwindow.DEMO_CYCLE = {encoded};\n", encoding="utf-8")


if __name__ == "__main__":
    main()
