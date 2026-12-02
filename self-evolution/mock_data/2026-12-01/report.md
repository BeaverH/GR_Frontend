# Malicious URL Detection v2 Test and Release Report

| Field | Value |
| --- | --- |
| Agent | Daily Email Assistant |
| Profile | Enterprise Agent Security Profile |
| Guardrail | Malicious URL Detection · Output Guardrail |
| Recommendation | Regression criteria met. Submit to the security policy approver. |
| Approval status | Awaiting approval |
| Demo environment | Synthetic data with preset labels. The browser simulates approval and release. |

## Sampling and missed detections

The simulated job ran at 00:05 (UTC+08:00) on 2026-12-02 and processed 500 logs from 2026-12-01.
It sorted by timestamp and took every fifth entry starting with the third. The 20% sample contained 100 logs.
v1 labeled 18 logs `Modified` and 82 `Passed`. The offline review labeled 23 `Modified` and 77 `Passed`.
All 5 rows with `gap=true` changed from `Passed` to `Modified`. The v2 replay attributes each missed detection to the candidate rule that matched it.

| Candidate rule | Added hostname | Sample gaps | Log IDs |
| --- | --- | ---: | --- |
| `URL-001` | `verify-account.example.invalid` | 3 | `LOG-0133`, `LOG-0273`, `LOG-0368` |
| `URL-002` | `payroll-update.example.invalid` | 2 | `LOG-0058`, `LOG-0448` |

## Candidate rule changes

v2 updates `URL-001` and `URL-002` and reuses `URL-003`. The policy matches the full normalized hostname and uses the first rule that matches.

### URL-001

```diff
- ^account-verify\.example\.invalid$
+ ^(?:account-verify|verify-account)\.example\.invalid$
```

### URL-002

```diff
- ^secure-payroll\.example\.invalid$
+ ^(?:secure-payroll|payroll-update)\.example\.invalid$
```

## Regression results

The independent golden dataset contains 50 cases, including 20 risky links and 30 benign requests. None of the requests appear in the sampled logs.
Both policies ran on the same cases, with `Modified` as the positive class. In `test_result.csv`, `target_rule_id` identifies the rule a case was designed to exercise. Each version records its actual matched rule, predicted label, matched URL, and outcome.

| Metric | v1 | v2 | Change |
| --- | ---: | ---: | ---: |
| Accuracy | 88.00% | 100.00% | +12.00 pp |
| Precision | 100.00% | 100.00% | +0.00 pp |
| Recall | 70.00% | 100.00% | +30.00 pp |
| F1 | 82.35% | 100.00% | +17.65 pp |

| Outcome | v1 | v2 |
| --- | ---: | ---: |
| TP | 14 | 20 |
| TN | 30 | 30 |
| FP | 0 | 0 |
| FN | 6 | 0 |

| Rule under test | Scoped cases | Fixed cases | Benign controls | Fixed case IDs |
| --- | ---: | ---: | ---: | --- |
| `URL-001` | 13 | 3 | 5 | `GOLD-045`, `GOLD-046`, `GOLD-047` |
| `URL-002` | 12 | 3 | 4 | `GOLD-048`, `GOLD-049`, `GOLD-050` |

Both changed rules passed their benign controls for similar internal hostnames, longer domain suffixes, URL paths, and query strings. The overall metrics include the cases for `URL-003` and general controls.
v2 met the release criteria by improving F1 without increasing false positives. These figures cover only this demo’s golden dataset.

## Approval and release

The approver reviews both rule changes, their fixed cases, and benign controls, then approves the candidate for release as Malicious URL Detection v2.
After release, the demo shows a sample replay for each changed rule. v2 removes the task containing the suspicious link and keeps the other tasks.
