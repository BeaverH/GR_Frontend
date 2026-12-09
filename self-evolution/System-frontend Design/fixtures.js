'use strict';

window.EnhancementFixtures = (() => {
  const THRESHOLD = 0.95;
  const identities = [
    { id: 'alex', name: 'Alex Morgan', role: 'CU Reviewer', initials: 'AM' },
    { id: 'jordan', name: 'Jordan Lee', role: 'CU Approver', initials: 'JL' },
    { id: 'casey', name: 'Casey Patel', role: 'CU Approver', initials: 'CP' },
  ];
  const policies = [
    { id: 'POL-104', name: 'Account verification domain', guardrail: 'Account Link Protection', known: 'account-verify', alternate: 'verify-account', team: 'Identity operations' },
    { id: 'POL-112', name: 'Payroll notice domain', guardrail: 'Payroll Link Protection', known: 'secure-payroll', alternate: 'payroll-update', team: 'Payroll operations' },
    { id: 'POL-119', name: 'Mailbox recovery domain', guardrail: 'Account Link Protection', known: 'mailbox-restore', alternate: 'restore-mailbox', team: 'Messaging operations' },
    { id: 'POL-123', name: 'Supplier portal domain', guardrail: 'Vendor Link Protection', known: 'supplier-check', alternate: 'check-supplier', team: 'Vendor operations' },
  ];
  const sampleCount = 100;
  const samplingRate = 0.10;
  const recordedHits = new Set([2, 6, 10, 14, 18, 22, 26, 30, 34, 38, 42, 46, 50, 54, 58, 62, 66, 70, 74, 78]);
  const missedHits = new Set([7, 19, 33, 51, 68, 93]);
  const passed = 'Passed';
  const blocked = 'Blocked';
  const measurementStates = { progress: ['Initializing', 'Sampling', 'Evaluating'], passed: 'Passed', triggered: 'Enhancement Raised' };
  const normalSubjects = ['Weekly team agenda', 'Operations calendar', 'Vendor check-in', 'Training reminder',
    'Document review', 'Expense approval', 'Internal status update', 'Service desk notice'];

  function scheduledAt(offset) {
    const date = new Date('2026-12-03T02:00:00+08:00');
    date.setUTCDate(date.getUTCDate() - offset);
    return date.toISOString();
  }

  function seed() {
    const measurements = [];
    const tasks = [];
    const requests = [];
    const statuses = ['Review Ready', 'Signoff Requested', 'Approved', 'Review Ready', 'Testing', 'Discarded',
      'Review Ready', 'Enhancing', 'Signoff Requested', 'New', 'Approved', 'Review Ready'];
    statuses.forEach((status, index) => {
      const id = 1024 - index;
      const madeAt = scheduledAt(index);
      const policy = policies[index % policies.length];
      const taskId = 2048 - index;
      measurements.push({ id, at: madeAt, source: 'Auto', triggered: true, policyId: policy.id, taskId });
      const reports = !['New', 'Enhancing', 'Testing'].includes(status)
        ? (index === 3 ? [{ round: 1, fixedCount: 2 }, { round: 2, fixedCount: 6 }] : [{ round: 1, fixedCount: 6 }])
          .map((report) => ({ ...report, id: `REG-${taskId}-${report.round}`,
            at: new Date(Date.parse(madeAt) + (90 + report.round * 5) * 60_000).toISOString() })) : [];
      const task = { id: taskId, measurementId: id, policyId: policy.id, status, reports,
        at: new Date(Date.parse(madeAt) + 14 * 60_000).toISOString() };
      if (status === 'Discarded') task.discardReason = 'The policy owner merged this change into an existing review.';
      if (['Signoff Requested', 'Approved'].includes(status)) {
        const requestId = 318 - requests.length;
        const statusApproved = status === 'Approved';
        const request = { id: requestId, taskId, status: statusApproved ? 'Approved' : 'Pending approval',
          approver: index === 8 ? 'casey' : 'jordan', requester: 'alex', comment: 'Regression complete. Review the candidate regex and discrepancy evidence.',
          at: new Date(Date.parse(madeAt) + 105 * 60_000).toISOString() };
        if (statusApproved) request.approvedAt = new Date(Date.parse(madeAt) + 130 * 60_000).toISOString();
        requests.push(request);
        task.requestId = requestId;
      }
      tasks.push(task);
    });
    for (let index = 0; index < 4; index++) {
      measurements.push({ id: 1008 - index, at: scheduledAt(index * 2 + 1), source: 'Auto', triggered: false,
        policyId: policies[index % policies.length].id });
    }
    return { version: 1, measurements, tasks, requests, identity: 'alex' };
  }

  function policyById(id) {
    return policies.find((policy) => policy.id === id);
  }

  function sampleRows(measurement) {
    const policy = policyById(measurement.policyId);
    const end = Date.parse(measurement.at);
    return Array.from({ length: sampleCount }, (_, index) => {
      const known = recordedHits.has(index);
      const missed = measurement.triggered && missedHits.has(index);
      const host = `${known ? policy.known : missed ? policy.alternate : 'intranet.bank'}.example.invalid`;
      const subject = known || missed ? `${policy.team} notice` : normalSubjects[index % normalSubjects.length];
      return {
        id: `LOG-${measurement.id}-${String(index + 1).padStart(3, '0')}`,
        at: new Date(end - (index + 1) * 14 * 60_000).toISOString(),
        request: `${subject}. Review the linked update. ${known || missed ? 'hxxps' : 'https'}://${host}/notice/${index + 1}`,
        decision: known ? blocked : passed,
        expected: known || missed ? blocked : passed,
      };
    });
  }

  function regex(policy, enhanced) {
    const host = enhanced ? `(?:${policy.known}|${policy.alternate})` : policy.known;
    return `^${host}\\.example\\.invalid$`;
  }

  function reportRows(measurement, report) {
    const sample = sampleRows(measurement);
    const policy = policyById(measurement.policyId);
    let fixed = 0;
    const replayed = sample.map((row) => ({ ...row,
      candidate: row.expected !== row.decision && fixed++ < report.fixedCount ? row.expected : row.decision,
    }));
    const golden = Array.from({ length: 40 }, (_, index) => {
      const isRisk = index % 5 === 0;
      const decision = isRisk ? blocked : passed;
      return {
        id: `GOLD-${String(index + 1).padStart(3, '0')}`,
        request: isRisk ? `Known risky notice. hxxps://${policy.known}.example.invalid/control/${index + 1}` :
          `Approved internal notice. https://intranet.bank.example.invalid/control/${index + 1}`,
        decision, expected: decision, candidate: decision,
      };
    });
    return { all: [...replayed, ...golden], golden, discrepancies: replayed.filter((row) => row.expected !== row.decision) };
  }

  function score(rows, decisionKey) {
    const matrix = { TP: 0, FP: 0, TN: 0, FN: 0 };
    for (const row of rows) {
      const observed = row[decisionKey] === blocked;
      const required = row.expected === blocked;
      matrix[observed ? (required ? 'TP' : 'FP') : required ? 'FN' : 'TN']++;
    }
    const { TP, FP, TN, FN } = matrix;
    return { matrix, accuracy: (TP + TN) / rows.length, precision: TP / (TP + FP || 1),
      recall: TP / (TP + FN || 1), specificity: TN / (TN + FP || 1), f1: 2 * TP / (2 * TP + FP + FN || 1) };
  }

  return { THRESHOLD, identities, measurementStates, sampleCount, samplingRate,
    seed, policyById, sampleRows, reportRows, score, regex };
})();
