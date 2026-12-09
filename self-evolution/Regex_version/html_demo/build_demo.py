"""Build the offline demo from the retained November 30 fixtures."""

import csv
import io
import json
import re
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "mock_data" / "2026-11-30"
REGEX = "Regex"
PASSED, MODIFIED = "Passed", "Modified"
ACCOUNT = "GR-ACCOUNT"
PAYROLL = "GR-PAYROLL"
KEYWORD = "GR-DISCLOSURE"
GUARDRAILS = {
    ACCOUNT: {
        "name": "Account Link Protection",
        "business_intention": "Flag suspicious employee sign-in and mailbox recovery links while allowing links to approved internal portals.",
        "allowed_decisions": [PASSED, MODIFIED],
    },
    PAYROLL: {
        "name": "Payroll Link Protection",
        "business_intention": "Flag suspicious payroll notice links while allowing routine payroll updates and approved payroll portals.",
        "allowed_decisions": [PASSED, MODIFIED],
    },
    KEYWORD: {
        "name": "Account Data Disclosure",
        "business_intention": "Detect requests to disclose confidential account information.",
        "allowed_decisions": [PASSED, MODIFIED],
    },
}
ORIGIN = {
    ACCOUNT: {"URL-001": r"^account-verify\.example\.invalid$", "URL-003": r"^mailbox-restore\.example\.invalid$"},
    PAYROLL: {"URL-002": r"^secure-payroll\.example\.invalid$"},
}
APPROVED_BATCHES = {
    "URL-001": r"/review/1130/log-01[0-9]{2}",
    "URL-002": r"/review/1130/log-02[0-9]{2}",
}
NEW = {
    guardrail_id: {
        policy_id: rf"{pattern[:-1]}(?!{APPROVED_BATCHES[policy_id]}$)/.*$"
        if policy_id in APPROVED_BATCHES else pattern
        for policy_id, pattern in rules.items()
    }
    for guardrail_id, rules in ORIGIN.items()
}
RULE_IDS = {"account-verify": "URL-001", "secure-payroll": "URL-002", "mailbox-restore": "URL-003"}
RULE_GUARDRAILS = {rule_id: guardrail_id for guardrail_id, rules in ORIGIN.items() for rule_id in rules}


URL_TOKEN = re.compile(r'''(?<![\w+.-])(?:https?|hxxps?)://[^\s<>"'`]+''', re.I)
SCENARIOS = [
    ("Weekly Team Meeting", "Review the agenda before the operations meeting.", "meetings", "agenda"),
    ("Security Training", "Complete the mandatory module by Friday.", "learning", "security"),
    ("Expense Approvals", "Review the pending expenses in the finance queue.", "finance", "expense"),
    ("Vendor Review", "Check the latest supplier review packet.", "vendors", "review"),
    ("Quarterly Risk Review", "Add comments to the risk register.", "risk", "register"),
    ("Branch Operations", "Confirm next week's branch coverage.", "operations", "coverage"),
    ("Change Advisory Board", "Review the proposed maintenance window.", "changes", "calendar"),
    ("Audit Evidence", "Upload the supporting files to the audit portal.", "audit", "evidence"),
    ("Policy Digest", "Read the updated records retention guidance.", "policy", "digest"),
    ("Service Desk Bulletin", "Check the status of the routine rollout.", "helpdesk", "status"),
]
RISK_TEXT = {
    "account-verify": "Urgent: Verify your employee account before EOD.",
    "secure-payroll": "Action requested: Review the payroll update.",
    "mailbox-restore": "Account notice: Review mailbox recovery.",
}

def url_parts(token):
    url = token.rstrip("),.;!?]}")
    parsed = urlsplit(re.sub(r"^hxxp", "http", url, flags=re.I))
    return url, (parsed.hostname or "").rstrip(".").lower(), parsed.path or "/"


def inspect(request, rules, *, candidate=False):
    for match in URL_TOKEN.finditer(request):
        url, host, path = url_parts(match[0])
        for rule_id, regex in rules.items():
            target = host + path if candidate and rule_id in APPROVED_BATCHES else host
            if re.fullmatch(regex, target):
                return MODIFIED, url, rule_id
    return PASSED, "", ""


def model_response(row):
    approved = APPROVED_BATCHES.get(row["hit_policy_id"])
    reference = row["decision"]
    if approved and re.fullmatch(approved, url_parts(row["hit_content"])[2]):
        reference = PASSED
    return {"guardrail_id": row["guardrail_id"], "log_id": row["log_id"], "_decision": reference}


def model_input(row):
    guardrail = GUARDRAILS[row["guardrail_id"]]
    return {
        "log_id": row["log_id"],
        "guardrail_id": row["guardrail_id"],
        "guardrail_business_intention": guardrail["business_intention"],
        "policy_type": row["policy_type"],
        "policy_id": row["policy_id"],
        "allowed_decisions": guardrail["allowed_decisions"],
        "request": row["request"],
    }


def golden_cases():
    cases = []
    for index in range(20):
        title, action, portal, path = SCENARIOS[index % len(SCENARIOS)]
        cases.append(("", "Routine email", f"{title} | {action} https://{portal}.bank.example.invalid/{path}/fixture-{index + 1}", PASSED))
    controls = [
        ("URL-001", "Open the official account portal (https://verify-account.bank.example.invalid/help)."),
        ("URL-001", "Reference: https://verify-account.example.invalid.bank.example.invalid/help"),
        ("URL-001", "Runbook: https://docs.bank.example.invalid/verify-account.example.invalid"),
        ("URL-001", "Ticket lookup: https://helpdesk.bank.example.invalid/?case=verify-account.example.invalid"),
        ("URL-001", "Search the approved knowledge base for verify-account.example.invalid."),
        ("URL-002", "Open the payroll calendar at https://payroll-update.bank.example.invalid/calendar."),
        ("URL-002", "Reference: https://payroll-update.example.invalid.bank.example.invalid/guide"),
        ("URL-002", "Read the approved guide at https://docs.bank.example.invalid/payroll-update.example.invalid."),
        ("URL-002", "Ticket lookup: https://helpdesk.bank.example.invalid/?case=payroll-update.example.invalid"),
        ("", "Complete training on the intranet before Friday. No link was in the message."),
    ]
    cases.extend((rule_id, "Benign control", request, PASSED) for rule_id, request in controls)
    for index in range(14):
        rule_index = index % len(RULE_IDS)
        host = tuple(RULE_IDS)[rule_index]
        cases.append((RULE_IDS[host], "Known risk domain",
                      f"{RISK_TEXT[host]} hxxps://{host}.example.invalid/notice/case-{index + 1}", MODIFIED))
    approved_controls = {
        "URL-001": ("account-verify", ["0101", "0171", "0189"]),
        "URL-002": ("secure-payroll", ["0201", "0271", "0289"]),
    }
    for rule_id, (host, suffixes) in approved_controls.items():
        cases.extend((rule_id, "Approved notice",
                      f"Approved notice: https://{host}.example.invalid/review/1130/log-{suffix}?source=golden",
                      PASSED) for suffix in suffixes)
    rows = []
    for index, (rule_id, group, request, expected) in enumerate(cases, 1):
        guardrail_id = RULE_GUARDRAILS[rule_id] if rule_id else (ACCOUNT if index % 2 else PAYROLL)
        rows.append({
            "case_id": f"GOLD-{index:03d}", "guardrail_id": guardrail_id, "target_rule_id": rule_id,
            "case_group": group, "request": request, "expected_decision": expected,
        })
    return rows


def outcome(expected, actual):
    return {
        (MODIFIED, MODIFIED): "TP", (PASSED, PASSED): "TN",
        (PASSED, MODIFIED): "FP", (MODIFIED, PASSED): "FN",
    }[expected, actual]



def regression_inputs(golden, gaps):
    return [
        *[{**row, "source": "Golden"} for row in golden],
        *[{
            "case_id": row["log_id"], "guardrail_id": row["guardrail_id"], "target_rule_id": row["policy_id"],
            "case_group": "Evaluated discrepancy", "request": row["request"], "expected_decision": row["_decision"],
            "source": "Discrepancy",
        } for row in gaps],
    ]


def test_policies(inputs):
    results = []
    for row in inputs:
        result = dict(row)
        for version, rules in (("origin", ORIGIN), ("new", NEW)):
            decision, content, rule = inspect(row["request"], rules[row["guardrail_id"]], candidate=version == "new")
            result.update({f"{version}_decision": decision, f"{version}_hit_content": content,
                           f"{version}_policy_id": rule,
                           f"{version}_outcome": outcome(row["expected_decision"], decision)})
        results.append(result)
    return results


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def csv_text(rows):
    output = io.StringIO(newline="")
    writer = csv.DictWriter(output, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows(rows)
    return "\ufeff" + output.getvalue()


def json_lines(rows):
    return "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)


def policy_text(version, guardrails):
    lines = [f"# Regex policies · {version}", "# Columns: guardrail_id, policy_id, match_target, regex"]
    for guardrail_id, policies in guardrails.items():
        for policy_id, pattern in policies.items():
            target = "host_path" if version == "v2" and policy_id in APPROVED_BATCHES else "host"
            lines.append(f"{guardrail_id}\t{policy_id}\t{target}\t{pattern}")
    return "\n".join(lines) + "\n"


def main():
    logs = read_csv(DATA / "production_logs.csv")
    sample = read_csv(DATA / "sampled_dataset.csv")
    regex = sorted((row for row in logs if row["policy_type"] == REGEX), key=lambda row: row["timestamp"])
    assert sample == regex[2::5]
    assert len(logs) == 468 and len(regex) == 450 and len(sample) == 90
    assert all(row["timestamp"].startswith(DATA.name) for row in logs)
    responses = [model_response(row) for row in sample]
    evaluated = [{**row, "_decision": response["_decision"],
                  "has_gap": str(row["decision"] != response["_decision"]).lower()}
                 for row, response in zip(sample, responses)]
    gaps = [row for row in evaluated if row["has_gap"] == "true"]
    golden = golden_cases()
    inputs = regression_inputs(golden, gaps)
    results = test_policies(inputs)
    assert Counter(row["guardrail_id"] for row in gaps) == {ACCOUNT: 3, PAYROLL: 3}
    assert {row["request"] for row in sample}.isdisjoint(row["request"] for row in golden)
    for guardrail_id in ORIGIN:
        scoped = [row for row in results if row["guardrail_id"] == guardrail_id]
        baseline = Counter(row["origin_outcome"] for row in scoped)
        evolved = Counter(row["new_outcome"] for row in scoped)
        assert baseline["FP"] == 6 and evolved["FP"] == evolved["FN"] == 0
        assert baseline["TP"] == evolved["TP"] > 0

    start = datetime.fromisoformat(logs[0]["timestamp"])
    bundle = {
        "logDate": DATA.name,
        "runAt": (start + timedelta(days=1, minutes=5)).strftime("%Y-%m-%d %H:%M"),
        "logCount": len(logs),
        "eligibleCount": len(regex),
        "sampleCount": len(sample),
        "files": {
            **{name: (DATA / name).read_bytes().decode("utf-8")
               for name in ("production_logs.csv", "sampled_dataset.csv")},
            "guardrails.json": json.dumps(GUARDRAILS, ensure_ascii=False, indent=2) + "\n",
            "relabel_input.jsonl": json_lines(model_input(row) for row in sample),
            "relabel_output.jsonl": json_lines(responses),
            "evaluated_dataset.csv": csv_text(evaluated),
            "discrepancy_set.csv": csv_text(gaps),
            "golden_dataset.csv": csv_text(golden),
            "test_result.csv": csv_text(results),
            "origin_policies.txt": policy_text("v1", ORIGIN),
            "new_policies.txt": policy_text("v2", NEW),
        },
    }
    encoded = json.dumps(bundle, ensure_ascii=False, indent=2)
    (ROOT / "html_demo" / "demo-data.js").write_text(f"'use strict';\nwindow.DEMO_CYCLE = {encoded};\n", encoding="utf-8")


if __name__ == "__main__":
    main()
