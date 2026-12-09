'use strict';

const cycle = window.DEMO_CYCLE;
const files = cycle?.files;
const guardrails = files ? JSON.parse(files['guardrails.json']) : {};
const REGEX = 'Regex';
const PASSED = 'Passed';
const MODIFIED = 'Modified';
const phases = [
  ['Measure', 'Sampling', 'Evaluation'], ['Enhance', 'Analyze and optimize', 'Regression', 'Release plan'],
  ['Review', 'Sign-off'], ['Release', 'Publish'],
];
const metricNames = ['Accuracy', 'Precision', 'Recall', 'Specificity', 'F1'];
const minimumF1 = 0.95;
const prompt = 'Use the guardrail’s business intention and allowed decisions to assess the request. Return guardrail_id, log_id and _decision.';
const departments = { governance: 'Policy governance', engineering: 'Guardrail engineering' };
const recordTime = () => new Date().toISOString();
const percent = (value) => `${(value * 100).toFixed(2)}%`;
const positive = (decision) => decision !== PASSED;
const ruleNames = { 'URL-001': 'Account verification', 'URL-002': 'Payroll notices', 'URL-003': 'Mailbox recovery' };
const $ = (selector) => document.querySelector(selector);
const html = (value) => String(value).replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
const labels = (name) => `<span class="label ${positive(name) ? 'modified' : 'passed'}">${html(name)}</span>`;
const action = (id, label, primary = false, guardrailId) => `<button class="${primary ? 'primary' : 'secondary'}" data-action="${id}"${guardrailId ? ` data-guardrail="${html(guardrailId)}"` : ''}>${label}</button>`;
const continueAction = (id, label, guardrailId) => action(id, label, true, guardrailId);
const initialState = () => ({ step: 0, sample: readSample(cycle), evaluation: null, candidates: [], plan: null, review: null, release: null });
const evaluationHistory = [];
const regressionHistory = [];
const signedCases = new Map();
let signedDatasetUrl;
let state;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseCsv(text) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '"') {
      if (quoted && input[i + 1] === '"') {
        field += char;
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && char === ',') {
      record.push(field);
      field = '';
    } else if (!quoted && char === '\n') {
      records.push([...record, field.replace(/\r$/, '')]);
      record = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (record.length || field) records.push([...record, field]);
  assert(!quoted && records.length > 1, 'The CSV file has an invalid format.');
  const columns = records.shift();
  return records.map((values) => {
    assert(values.length === columns.length, 'The CSV row does not match the header column count.');
    return Object.fromEntries(columns.map((key, index) => [key, values[index]]));
  });
}

function parsePolicies(text, guardrailId) {
  return text.trim().split(/\r?\n/).filter((line) => line && !line.startsWith('#')).flatMap((line) => {
    const [id, policyId, target, pattern] = line.split('\t');
    return id === guardrailId ? [{ id: policyId, target, pattern, regex: new RegExp(pattern) }] : [];
  });
}

function extractUrls(request) {
  const tokens = request.matchAll(/(?<![\w+.-])(?:https?|hxxps?):\/\/[^\s<>"'`]+/gi);
  return Array.from(tokens, ([token]) => token.replace(/[),.;!?\]}]+$/, '')).flatMap((content) => {
    try {
      const url = new URL(content.replace(/^hxxp/i, 'http'));
      return [{ content, host: url.hostname.toLowerCase().replace(/\.+$/, ''), path: url.pathname }];
    } catch {
      return [];
    }
  });
}

function applyPolicies(request, rules) {
  for (const { content, host, path } of extractUrls(request)) {
    const hit = rules.find((rule) => rule.regex.test(rule.target === 'host_path' ? host + path : host));
    if (hit) return { label: MODIFIED, content, rule: hit.id };
  }
  return { label: PASSED, content: '', rule: '' };
}

function compare(expected, predicted) {
  if (positive(predicted)) return positive(expected) ? 'TP' : 'FP';
  return positive(expected) ? 'FN' : 'TN';
}

function score(results, getOutcome) {
  const counts = { TP: 0, FP: 0, TN: 0, FN: 0 };
  for (const result of results) counts[getOutcome(result)]++;
  const { TP, FP, TN, FN } = counts;
  return {
    counts,
    metrics: [(TP + TN) / results.length, TP / (TP + FP || 1), TP / (TP + FN || 1),
      TN / (TN + FP || 1), 2 * TP / (2 * TP + FP + FN || 1)],
  };
}

function readSample(cycle) {
  const logs = parseCsv(cycle.files['production_logs.csv']);
  const eligible = logs.filter((row) => row.policy_type === REGEX).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const sample = eligible.filter((_, index) => index % 5 === 2);
  const expected = parseCsv(cycle.files['sampled_dataset.csv']);
  assert(logs.length === cycle.logCount && eligible.length === cycle.eligibleCount &&
    sample.length === cycle.sampleCount && expected.length === sample.length &&
    sample.every((row, index) => Object.entries(row).every(([key, value]) => expected[index][key] === value)),
  `The sampled logs for ${cycle.logDate} do not match the saved dataset.`);
  return sample;
}

function modelInput(row) {
  const guardrail = guardrails[row.guardrail_id];
  assert(guardrail, `Unknown guardrail ${row.guardrail_id}.`);
  return {
    log_id: row.log_id,
    guardrail_id: row.guardrail_id,
    guardrail_business_intention: guardrail.business_intention,
    policy_type: row.policy_type,
    policy_id: row.policy_id,
    allowed_decisions: guardrail.allowed_decisions,
    request: row.request,
  };
}

function runRelabeling() {
  const key = ({ guardrail_id, log_id }) => `${guardrail_id}/${log_id}`;
  const indexed = (rows) => new Map(rows.map((row) => [key(row), row]));
  const jsonLines = (name) => files[name].trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const savedInputs = indexed(jsonLines('relabel_input.jsonl'));
  const responses = indexed(jsonLines('relabel_output.jsonl'));
  const savedEvaluation = indexed(parseCsv(files['evaluated_dataset.csv']));
  const rows = state.sample.map((row) => {
    const input = modelInput(row);
    const decision = responses.get(key(row))?._decision;
    assert(JSON.stringify(input) === JSON.stringify(savedInputs.get(key(row))) &&
      input.allowed_decisions.includes(decision), `Invalid simulated model response for ${row.log_id}.`);
    const result = { ...row, _decision: decision, has_gap: String(row.decision !== decision) };
    const expected = savedEvaluation.get(key(row));
    assert(expected && Object.entries(result).every(([field, value]) => expected[field] === value),
      `The evaluated dataset does not match ${row.log_id}.`);
    return result;
  });
  const scores = score(rows, (row) => compare(row._decision, row.decision));
  const differences = rows.filter((row) => row.has_gap === 'true');
  const savedGaps = parseCsv(files['discrepancy_set.csv']);
  assert(differences.length === savedGaps.length && differences.every((row, index) => key(row) === key(savedGaps[index])),
    'The discrepancy set does not match the evaluated dataset.');
  state.evaluation = {
    id: `EVAL-${evaluationHistory.length + 1}`, at: recordTime(), rows, differences, scores,
    trigger: scores.metrics.at(-1) < minimumF1,
  };
  evaluationHistory.push(state.evaluation);
}

function gaps() {
  return state.evaluation?.differences ?? [];
}

function buildCandidates(differences) {
  const ids = [...new Set(differences.map((row) => row.guardrail_id))].sort();
  return ids.map((id) => {
    const rows = differences.filter((row) => row.guardrail_id === id);
    const origin = parsePolicies(files['origin_policies.txt'], id);
    const next = parsePolicies(files['new_policies.txt'], id);
    assert(origin.length && next.length, `The regex policy set for ${id} is missing.`);
    const baseline = new Map(origin.map((rule) => [rule.id, rule]));
    const changes = next.filter((rule) => baseline.get(rule.id)?.pattern !== rule.pattern ||
      baseline.get(rule.id)?.target !== rule.target).map((rule) => ({
      id: rule.id, before: baseline.get(rule.id)?.pattern, after: rule.pattern,
      target: rule.target, evidence: [],
    }));
    for (const row of rows) {
      const previous = applyPolicies(row.request, origin.filter((rule) => rule.id === row.policy_id));
      const hit = applyPolicies(row.request, next);
      const change = changes.find((rule) => rule.id === row.policy_id);
      assert(previous.label === row.decision && hit.label === row._decision && change,
        `No changed policy in ${id} resolves ${row.log_id}.`);
      change.evidence.push({ row, hit });
    }
    assert(changes.length && changes.every((rule) => rule.evidence.length),
      `Each changed policy for ${id} must have at least one discrepancy.`);
    return { id, origin, next, rows, changes, regression: null };
  });
}

function runRegression(guardrailId) {
  const candidate = state.candidates.find(({ id }) => id === guardrailId);
  if (!candidate || candidate.regression) return;
  const golden = parseCsv(files['golden_dataset.csv']).filter((row) => row.guardrail_id === guardrailId);
  const differences = gaps().filter((row) => row.guardrail_id === guardrailId);
  const saved = new Map(parseCsv(files['test_result.csv']).filter((row) => row.guardrail_id === guardrailId)
    .map((row) => [row.case_id, row]));
  const inputs = [
    ...golden.map((row) => ({ ...row, source: 'Golden' })),
    ...differences.map((row) => ({
      case_id: row.log_id, guardrail_id: row.guardrail_id, target_rule_id: row.policy_id,
      case_group: 'Evaluated discrepancy', request: row.request, expected_decision: row._decision, source: 'Discrepancy',
    })),
  ];
  assert(golden.length && inputs.length === saved.size, `Check the regression fixtures for ${guardrailId}.`);
  const results = inputs.map((row) => {
    const result = { ...row };
    for (const [version, rules] of [['origin', candidate.origin], ['new', candidate.next]]) {
      const hit = applyPolicies(row.request, rules);
      result[`${version}_decision`] = hit.label;
      result[`${version}_hit_content`] = hit.content;
      result[`${version}_policy_id`] = hit.rule;
      result[`${version}_outcome`] = compare(row.expected_decision, hit.label);
    }
    const expected = saved.get(row.case_id);
    assert(expected && Object.entries(result).every(([field, value]) => expected[field] === value),
      `Unexpected regression result for ${guardrailId}/${row.case_id}.`);
    return result;
  });
  const before = score(results, (row) => row.origin_outcome);
  const after = score(results, (row) => row.new_outcome);
  candidate.regression = {
    id: `REG-${regressionHistory.length + 1}`, guardrailId, at: recordTime(),
    changes: candidate.changes, results, before, after,
    passed: after.metrics.at(-1) > before.metrics.at(-1) && after.counts.FP <= before.counts.FP,
  };
  regressionHistory.push(candidate.regression);
}

function canPreparePlan() {
  return state.candidates.every(({ regression }) => regression) &&
    state.candidates.some(({ regression }) => regression?.passed);
}

function renderNav() {
  const signed = reviewSigned(state.review);
  const done = [state.sample.length, state.evaluation, state.candidates.length,
    state.candidates.length && state.candidates.every(({ regression }) => regression), state.review, signed, state.release?.published];
  const enabled = [true, state.sample.length, state.evaluation?.trigger, state.candidates.length, canPreparePlan(), state.review, signed];
  let index = 0;
  $('#step-nav').innerHTML = phases.map(([phase, ...names]) => `<div class="step-group">
    <span class="phase-name">${phase}</span><div class="phase-steps">${names.map((name) => {
      const step = index++;
      return `<button class="step" data-step="${step}" data-done="${Boolean(done[step])}" ${enabled[step] ? '' : 'disabled'}
        ${step === state.step ? 'aria-current="step"' : ''}>${name}</button>`;
    }).join('')}</div></div>`).join('');
}

function renderMonitor() {
  const misses = gaps();
  const gapRows = new Map(misses.map((row) => [row.log_id, row]));
  const published = state.release?.published ? state.plan.candidates : [];
  const releasedResults = new Map(published.flatMap(({ changes }) => changes.flatMap(({ evidence }) =>
    evidence.map(({ row, hit }) => [row.log_id, hit.label]))));
  const resolved = new Set((state.review?.cases ?? []).filter((row) =>
    releasedResults.get(row.log_id) === row.expected_decision).map((row) => row.log_id));
  const fixed = resolved.size;
  const sampledGuardrails = new Set(state.sample.map((row) => row.guardrail_id));
  $('#live-version').textContent = state.candidates.length ? `${published.length} / ${state.candidates.length} guardrails released` :
    `${sampledGuardrails.size} sampled guardrails`;
  $('#grid-stat').textContent = `${state.sample.length} / ${cycle.sampleCount}`;
  $('#sample-grid').innerHTML = state.sample.map((row, index) => {
    const isGap = gapRows.has(row.log_id);
    const fixedInV2 = resolved.has(row.log_id);
    const status = isGap ? (fixedInV2 ? 'fixed' : 'gap') : (positive(row.decision) ? 'modified' : 'pass');
    const gapStatus = releasedResults.has(row.log_id) ? 'v2 differs from the signed decision' : 'Decision gap';
    const description = `${row.log_id} · ${row.guardrail_id} · ${isGap ? (fixedInV2 ? 'Fixed in v2' : gapStatus) : row.decision}`;
    return `<button ${index !== 0 ? 'tabindex="-1"' : ''} class="grid-cell" data-status="${status}" data-log="${row.log_id}" aria-label="${description}" title="${description}"></button>`;
  }).join('');
  const legend = '<span><i class="pass-key"></i>Passed</span><span><i class="modified-key"></i>Modified</span>';
  const remaining = misses.length - fixed;
  $('#legend').innerHTML = legend +
    (remaining ? `<span><i class="gap-key"></i>${remaining} gaps</span>` : '') +
    (fixed ? `<span><i class="fixed-key"></i>${fixed} fixed</span>` : '');
}

function heading(title, description, status, tone = '') {
  const badge = status ? `<span class="stage-status ${tone}">${status}</span>` : '';
  return `<header class="stage-header"><h2 tabindex="-1">${title}</h2>${badge}${description ? `<p>${description}</p>` : ''}</header>`;
}

function facts(entries) {
  return `<dl class="facts">${entries.map(([title, value]) => `<div><dt>${title}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

function table(headers, rows, title) {
  return `<div class="table-box" tabindex="0" role="region" aria-label="${title}"><table aria-label="${title}"><thead><tr>${headers.map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function sampleTable(rows, { reviewed = false, historyId = '' } = {}) {
  const headers = ['Log ID', 'Guardrail ID', 'Policy ID', 'Production', ...(reviewed ? ['External model', 'Gap'] : []), 'Request content', 'Details'];
  return table(headers, rows.map((row) => `<tr><td class="id">${row.log_id}</td><td class="id">${row.guardrail_id}</td>
    <td class="id">${row.policy_id}</td><td>${labels(row.decision)}</td>
    ${reviewed ? `<td>${labels(row._decision)}</td><td>${row.has_gap === 'true' ? '<span class="label gap">true</span>' : 'false'}</td>` : ''}
    <td class="request">${html(row.request)}</td><td><button class="text-button" data-log="${row.log_id}"
      data-evaluation="${historyId}" aria-label="View ${row.log_id}">View</button></td></tr>`),
  reviewed ? 'Evaluated logs' : 'Sampling results');
}

function samplingView() {
  return heading('Measure 1/2: Sampling', 'Automatically trigger sampling in scheduled.',
    'Sample ready', 'success') +
    facts([['Log date · UTC+08:00', cycle.logDate], ['Scheduled run · UTC+08:00', cycle.runAt], ['Sampling rate', '20%']]) +
    `<p class="note">Filter ${cycle.logCount} events to ${cycle.eligibleCount} regex evaluations, sort by timestamp, then select positions 3, 8, 13, and so on.</p>` +
    `<p>Sampled <strong>${state.sample.length} evaluations</strong> across ${new Set(state.sample.map((row) => row.guardrail_id)).size} guardrails.</p>` +
    sampleTable(state.sample) +
    `<div class="actions">${continueAction('next', 'Continue to evaluation →')}</div>`;
}

function scopeTitle(id) {
  return `<span class="scope-id">${html(id)}</span> ${html(guardrails[id].name)}`;
}

function disclosure(title, body) {
  return `<details class="record-details"><summary>${title}</summary><div>${body}</div></details>`;
}

function metrics(after, before) {
  return `<dl class="metrics">${metricNames.map((title, index) => `<div><dt>${title}</dt>
    <dd><span>${percent(after.metrics[index])}</span></dd>
    ${before ? `<small>Current ${percent(before.metrics[index])}</small>` : ''}</div>`).join('')}</dl>`;
}

function confusion({ counts }) {
  return Object.entries(counts).map(([name, count]) => `${name} ${count}`).join(' · ');
}

function evaluationRecord({ id, at, rows, differences, scores, trigger }) {
  const inputButtons = [...new Set(rows.map((row) => row.guardrail_id))].sort().map((guardrailId) => {
    const row = rows.find((item) => item.guardrail_id === guardrailId);
    return `<button class="text-button" data-model-log="${row.log_id}">Inspect external model input · ${html(guardrailId)}</button>`;
  }).join('');
  return facts([['Evaluation ID', id], ['Recorded at · UTC', at], ['Model', 'Simulated external LLM']]) +
    `<p class="note">Evaluation time · 1.2 s (simulated)</p>` +
    disclosure('Evaluation prompt', `<p>${html(prompt)}</p><div class="actions">${inputButtons}</div>`) +
    metrics(scores) + `<p class="note">${confusion(scores)} · Positive class: Modified or Blocked</p>
    <p class="enhance-condition"><strong>${trigger ? 'Enhance available.' : 'Within safety range.'}</strong> In this demo, you can proceed to Enhance when <strong>F1 &lt; ${minimumF1}</strong>.</p>
    <h3>Discrepancy set · ${differences.length}</h3>` +
    (differences.length ? sampleTable(differences, { reviewed: true, historyId: id }) : '<p>No discrepancies.</p>') +
    disclosure(`Sampled logs with external decisions · ${rows.length}`, sampleTable(rows, { reviewed: true, historyId: id }));
}

function historyEntries(records, renderRecord) {
  const entries = [...records].reverse().map((record) => disclosure(`${record.id} · ${record.at}`, renderRecord(record))).join('');
  return entries || '<p class="note">No earlier records in this demo session.</p>';
}

function evaluationView() {
  const record = state.evaluation;
  const initial = heading('Measure 2/2: Evaluation',
    'Compare production decisions with decisions derived from external models. Use the external decisions as reference labels to calculate the confusion matrix and its metrics for the production decisions.',
    record.trigger ? 'Evolution triggered' : 'Within safety range', record.trigger ? 'pending' : 'success');
  return initial + evaluationRecord(record) +
    (record.trigger ? `<div class="actions">${continueAction('next', 'Analyze and optimize →')}</div>` : '');
}

function optimizeView() {
  const ready = state.candidates.length > 0;
  const initial = heading('Enhance 1/3: Analyze and optimize',
    'Identify the cause of each discrepancy and revise the affected regex rule.<br>* From this step, the policies are group by guardrail.',
    ready ? 'Candidates ready' : 'No discrepancies', ready ? 'success' : '');
  if (!ready) return initial;
  const sections = state.candidates.map(({ id, rows, changes }) => {
    const policies = [...new Set(rows.map((row) => row.policy_id))].join(', ');
    return `<section class="guardrail-card" data-candidate="${id}"><header class="rule-header"><h3>${scopeTitle(id)}</h3></header>
      <p class="root-cause"><strong>Root cause</strong> · ${policies} matches the entire hostname. The simulated reference marks ${rows.length}
        previously modified links as approved notices whose URL paths identify an approved batch.</p>
      ${changes.map(ruleProposal).join('')}
      ${disclosure(`Discrepancy set · ${rows.length}`, sampleTable(rows, { reviewed: true }))}</section>`;
  }).join('');
  return initial + `<div class="rule-sections">${sections}</div>
    <div class="actions">${continueAction('next', 'Continue to regression →')}</div>`;
}

function ruleProposal({ id, before, after, evidence }) {
  const cases = evidence.map(({ row }) => `<button class="chip-button" data-log="${row.log_id}" aria-label="View ${row.log_id}">${row.log_id}</button>`).join('');
  return `<section class="rule-section" data-proposal="${id}">
    <header class="rule-header"><h4><code>${id}</code> ${ruleNames[id]}</h4><span class="label modified">${evidence.length} gaps addressed</span></header>
    <p class="note">v2 matches the normalized hostname and path, with an exception for the simulated approved batch.</p>
    <div class="diff" aria-label="Regex comparison for ${id}"><div class="diff-line remove"><b aria-label="Removed">−</b><pre>${html(before)}</pre></div>
      <div class="diff-line add"><b aria-label="Added">+</b><pre>${html(after)}</pre></div></div>
    <div class="rule-evidence"><h5>Discrepancy evidence</h5><div class="actions">${cases}</div></div>
  </section>`;
}

function testView() {
  const tested = state.candidates.filter(({ regression }) => regression).length;
  return heading('Enhance 2/3: Regression',
    'Compare current and candidate guardrail versions on golden-dataset and discrepancy samples.',
    `${tested} / ${state.candidates.length} tested`, tested ? 'success' : '') +
    `<div class="rule-sections">${state.candidates.map(testGuardrail).join('')}</div>
    <div class="actions">${canPreparePlan() ? continueAction('next', 'Continue to release plan →') : ''}</div>`;
}

function testGuardrail({ id, regression }) {
  return `<section class="guardrail-card" data-test-guardrail="${id}"><header class="rule-header"><h3>${scopeTitle(id)}</h3></header>
    ${regression ? regressionRecord(regression) : `<div class="actions">${continueAction('test', 'Run regression', id)}</div>`}
    ${disclosure('Regression history', historyEntries(regressionHistory.filter((record) => record.guardrailId === id && record !== regression), regressionRecord))}
  </section>`;
}

function regressionRecord({ id, guardrailId, at, changes, results, before, after, passed }, { showRules = true } = {}) {
  const status = `<span class="stage-status ${passed ? 'success' : 'pending'}">${passed ? 'Release criteria met' : 'Release criteria not met'}</span>`;
  const countHeaders = Object.keys(before.counts);
  const countRows = [['Current', before.counts], ['Candidate', after.counts]].map(([version, counts]) =>
    `<tr><th scope="row">${version}</th>${countHeaders.map((name) => `<td>${counts[name]}</td>`).join('')}</tr>`).join('');
  const datasets = ['Golden', 'Discrepancy'].map((type) => {
    const rows = results.filter((row) => row.source === type);
    const title = type === 'Golden' ? 'Golden Dataset' : 'Discrepancy Set';
    return disclosure(`${title} · ${rows.length}`, table(['Case ID', 'Policy', 'Reference', 'Current', 'Candidate', 'Details'],
      rows.map((row) => `<tr><td class="id">${row.case_id}</td><td>${html(row.target_rule_id || '—')}</td>
        <td>${labels(row.expected_decision)}</td><td>${labels(row.origin_decision)} ${row.origin_outcome}</td>
        <td>${labels(row.new_decision)} ${row.new_outcome}</td><td><button class="text-button" data-regression="${id}"
        data-case="${row.case_id}" aria-label="View ${row.case_id}">View</button></td></tr>`), title));
  }).join('');
  return facts([['Regression ID', id], ['Recorded at · UTC', at], ['Release gate', status]]) +
    `<p class="note">Environment · simulated production regex runner</p>
    <div class="regression-summary">${metrics(after, before)}
    <table class="regression-counts" aria-label="${html(guardrailId)} regression decision counts">
      <thead><tr><th scope="col">Version</th>${countHeaders.map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead>
      <tbody>${countRows}</tbody></table></div>
    <p class="note">Gate · F1 must improve and FP must stay the same or decrease.</p>` +
    (showRules ? disclosure('Candidate regex and discrepancy evidence', changes.map(ruleProposal).join('')) : '') + datasets;
}

function planView() {
  const plan = state.plan;
  const initial = heading('Enhance 3/3: Release plan',
    'Combine candidates that pass regression into one release plan for review.',
    state.review ? 'Submitted' : 'Evolution plan ready', 'success');
  return initial + facts([['Evolution plan ID', plan.id], ['Created at · UTC', plan.at], ['Guardrail candidates', plan.candidates.length]]) +
    `<div class="rule-sections">${plan.candidates.map(planCandidate).join('')}</div>
    <div class="actions">${state.review ? continueAction('next', 'Open release review →') : continueAction('submit', 'Submit for release review')}</div>`;
}

function planCandidate({ id, changes, regression }) {
  return `<section class="guardrail-card"><header class="rule-header"><h3>${scopeTitle(id)}</h3></header>
    ${changes.map(ruleProposal).join('')}
    ${disclosure(`Latest regression report · ${regression.id}`, regressionRecord(regression, { showRules: false }))}</section>`;
}

function reviewView() {
  const review = state.review;
  const signed = reviewSigned(review);
  const initial = heading('Review: Sign-off',
    'Policy governance and guardrail engineering confirm the discrepancy decisions and sign off on the release plan.',
    signed ? 'Signed · ready for release' : 'Awaiting sign-off', signed ? 'success' : 'pending');
  const signatures = Object.entries(departments).map(([id, name]) => {
    const task = id === 'governance' ? 'Confirm regex rule correctness and reviewed labels.' : 'Confirm policy execution and technical risks.';
    const signedAt = review.signatures[id];
    return `<section class="rule-section"><h3>${name}</h3><p class="note">${task}</p>
      ${signedAt ? `<span class="stage-status success">Signed · ${signedAt}</span>` : action(`sign-${id}`, `Sign as ${name}`)}</section>`;
  }).join('');
  const candidates = state.plan.candidates.map((candidate) => {
    const { id } = candidate;
    const rows = review.cases.filter((row) => row.guardrail_id === id);
    return `<section class="guardrail-card" data-review-guardrail="${id}"><h3>${scopeTitle(id)}</h3>
      ${disclosure('Candidate policies and regression report', planCandidate(candidate))}
      <h4>${signed ? 'Signed discrepancy samples' : 'Review discrepancy labels'}</h4>
      ${reviewCases(rows, candidate)}</section>`;
  }).join('');
  const reviewActions = signed ? `<div class="actions">
    <a class="secondary" href="${signedDatasetUrl}" download="signed_test_dataset.csv">Download signed test dataset</a>
    ${action('next', 'Continue to release →', true)}</div>` : '';
  return initial + facts([['Release plan ID', state.release.id], ['Review ID', review.id], ['Submitted at · UTC', state.release.at]]) +
    `<div class="rule-sections">${candidates}</div><div class="rule-sections">${signatures}</div>` +
    (signed ? `<p class="note">${review.cases.length} signed cases added to the guardrail test datasets.</p>` :
      '<p class="note">Open View to review a decision. Editing a decision clears any existing signature. Decisions lock once both departments sign.</p>') + reviewActions;
}

function reviewCases(rows, { changes }) {
  const predictions = new Map(changes.flatMap(({ evidence }) => evidence.map(({ row, hit }) => [row.log_id, hit.label])));
  return table(['Log ID', 'Policy', 'External model', 'Candidate', 'Details'], rows.map((row) =>
    `<tr><td class="id">${row.log_id}</td><td>${row.policy_id}</td><td>${labels(row._decision)}</td><td>${labels(predictions.get(row.log_id))}</td>
      <td><button class="text-button" data-log="${row.log_id}" aria-label="View ${row.log_id}">View</button></td></tr>`),
  'Discrepancy label review');
}

function releaseView() {
  const publishButton = state.release.published
    ? '<button type="button" class="primary" disabled>Published</button>'
    : continueAction('publish', 'Publish');
  return heading('Release: Publish', 'Publish the approved guardrail versions in the simulation.') + publishButton;
}

const views = [samplingView, evaluationView, optimizeView, testView, planView, reviewView, releaseView];

function renderStageHistory() {
  const panel = $('#stage-history');
  const evaluating = state.step === 1;
  panel.hidden = state.step > 1;
  panel.open = false;
  panel.querySelector('summary').textContent = evaluating ? 'Evaluation history' : 'Sampling history';
  panel.querySelector('.history-content').innerHTML = evaluating
    ? historyEntries(evaluationHistory.filter((record) => record !== state.evaluation), evaluationRecord)
    : '';
}

function render({ focus = false } = {}) {
  renderNav();
  renderMonitor();
  $('#stage').innerHTML = views[state.step]();
  renderStageHistory();
  if (focus) ($('#stage h2, #stage button:not(:disabled)') ?? $('#stage')).focus({ preventScroll: true });
}

function showModal(title, body) {
  $('#modal-title').textContent = title;
  $('#modal-content').innerHTML = body;
  $('#detail-modal').showModal();
}

function reviewedDecision(row) {
  if (reviewSigned(state.review)) return labels(row.expected_decision);
  const allowed = guardrails[row.guardrail_id].allowed_decisions;
  return `<select aria-label="Reviewed decision for ${row.log_id}" data-review-log="${row.log_id}" data-guardrail="${row.guardrail_id}">
    ${allowed.map((value) => `<option${row.expected_decision === value ? ' selected' : ''}>${html(value)}</option>`).join('')}</select>`;
}

function showLog(id, evaluationId) {
  const record = evaluationId ? evaluationHistory.find((item) => item.id === evaluationId) : state.evaluation;
  const rows = state.step > 0 && record ? record.rows : state.sample;
  const row = rows.find((log) => log.log_id === id);
  if (!row) return;
  const showComparison = state.step > 0 && Boolean(row._decision);
  const candidate = showComparison ? state.candidates.find((record) => record.id === row.guardrail_id) : undefined;
  const replay = candidate?.changes.flatMap(({ evidence }) => evidence).find((item) => item.row.log_id === id);
  const reviewCase = state.step === 5 ? state.review?.cases.find((item) => item.log_id === id) : undefined;
  const currentDecision = labels(row.decision);
  const comparison = showComparison ? `<table class="decision-comparison" aria-label="Decision comparison">
    <thead><tr><th scope="col">Current Decision</th><th scope="col">External Model Decision</th></tr></thead>
    <tbody><tr><td>${currentDecision}</td><td>${labels(row._decision)}</td></tr></tbody>
    </table>` : '';
  showModal(row.log_id, `${comparison}
    <dl>${showComparison ? '' : `<dt>Current Decision</dt><dd>${currentDecision}</dd>`}
    ${reviewCase ? `<dt>Reviewed decision</dt><dd>${reviewedDecision(reviewCase)}</dd>` : ''}
    <dt>Timestamp</dt><dd>${row.timestamp}</dd><dt>Guardrail ID</dt><dd><code>${row.guardrail_id}</code></dd>
    <dt>Guardrail type</dt><dd>${html(row.guardrail_type)}</dd><dt>Policy type</dt><dd>${html(row.policy_type)}</dd>
    <dt>Policy ID</dt><dd><code>${row.policy_id}</code></dd>
    <dt>Matched URL</dt><dd>${row.hit_content ? html(row.hit_content) : '—'}</dd><dt>Matched Rule</dt><dd><code>${row.hit_policy ? html(row.hit_policy) : '—'}</code></dd>
    ${replay ? `<dt>v2 candidate result</dt><dd><code>${replay.hit.rule || 'No rule matched'}</code> · ${labels(replay.hit.label)}</dd><dt>v2 matched URL</dt><dd>${html(replay.hit.content || '—')}</dd>` : ''}</dl>
    <h3>Request Content</h3><pre class="detail-box">${html(row.request)}</pre>`);
}

function showModelInput(id) {
  const row = state.sample.find((log) => log.log_id === id);
  if (row) showModal('Simulated external model input', `<pre class="detail-box">${html(JSON.stringify(modelInput(row), null, 2))}</pre>`);
}

function showTest(regressionId, id) {
  const record = regressionHistory.find((item) => item.id === regressionId);
  const row = record?.results.find((result) => result.case_id === id);
  if (!row) return;
  showModal(row.case_id, `<dl><dt>Guardrail ID</dt><dd><code>${row.guardrail_id}</code></dd><dt>Rule under test</dt><dd>${html(row.target_rule_id || 'General control')}</dd><dt>Case type</dt><dd>${html(row.case_group)}</dd><dt>Reference decision</dt><dd>${labels(row.expected_decision)}</dd>
    <dt>v1</dt><dd>${labels(row.origin_decision)} ${row.origin_outcome} · ${row.origin_policy_id || 'No rule matched'}</dd>
    <dt>v1 matched URL</dt><dd>${html(row.origin_hit_content || '—')}</dd>
    <dt>v2</dt><dd>${labels(row.new_decision)} ${row.new_outcome} · ${row.new_policy_id || 'No rule matched'}</dd>
    <dt>v2 matched URL</dt><dd>${html(row.new_hit_content || '—')}</dd></dl><h3>Request Content</h3><pre class="detail-box">${html(row.request)}</pre>`);
}

function reset() {
  state = initialState();
  $('#sidebar-toggle').setAttribute('aria-expanded', 'false');
  render({ focus: true });
  window.scrollTo(0, 0);
  $('#announce').textContent = 'Demo restarted.';
}

function updateTestDatasetDownload() {
  const golden = parseCsv(files['golden_dataset.csv']).map((row) => ({
    ...row, source: 'Golden', model_decision: '', release_id: '', signed_at: '',
  }));
  const rows = [...golden, ...signedCases.values()];
  const header = Object.keys(golden[0]);
  const cells = (values) => values.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(',');
  const csv = '\uFEFF' + [cells(header), ...rows.map((row) => cells(header.map((field) => row[field])))].join('\r\n') + '\r\n';
  if (signedDatasetUrl) URL.revokeObjectURL(signedDatasetUrl);
  signedDatasetUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
}

function createPlan() {
  if (state.plan || !canPreparePlan()) return;
  state.plan = {
    id: `EVO-${state.evaluation.id.slice(5)}`, at: recordTime(),
    candidates: state.candidates.filter(({ regression }) => regression.passed),
  };
}

function submitReview() {
  if (!state.plan || state.review) return;
  const suffix = state.evaluation.id.slice(5);
  const cases = state.plan.candidates.flatMap(({ changes }) => changes.flatMap(({ evidence }) =>
    evidence.map(({ row }) => ({ ...row, expected_decision: row._decision }))));
  state.release = { id: `REL-${suffix}`, at: recordTime(), published: false };
  state.review = { id: `REV-${suffix}`, cases, signatures: {} };
  state.step = 5;
}

function reviewSigned(review) {
  return Object.keys(departments).every((id) => review?.signatures[id]);
}

function signReview(department) {
  const review = state.review;
  if (!review || review.signatures[department]) return;
  const at = recordTime();
  review.signatures[department] = at;
  if (!reviewSigned(review)) return;
  for (const row of review.cases) {
    signedCases.set(`${row.guardrail_id}/${row.log_id}`, {
      case_id: row.log_id, guardrail_id: row.guardrail_id, target_rule_id: row.policy_id,
      case_group: 'Signed discrepancy', request: row.request, expected_decision: row.expected_decision,
      source: 'Signed discrepancy', model_decision: row._decision, release_id: state.release.id, signed_at: at,
    });
  }
  updateTestDatasetDownload();
}

const handlers = {
  test: runRegression,
  submit: submitReview,
  'sign-governance': () => signReview('governance'),
  'sign-engineering': () => signReview('engineering'),
  publish: () => {
    if (reviewSigned(state.review)) state.release.published = true;
  },
};

function listen() {
  const sidebarToggle = $('#sidebar-toggle');
  sidebarToggle.addEventListener('click', () => {
    const isOpen = sidebarToggle.getAttribute('aria-expanded') === 'true';
    sidebarToggle.setAttribute('aria-expanded', String(!isOpen));
  });
  $('.workflow-sidebar').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || sidebarToggle.getAttribute('aria-expanded') !== 'true' || !sidebarToggle.offsetWidth) return;
    sidebarToggle.setAttribute('aria-expanded', 'false');
    sidebarToggle.focus();
  });
  $('#reset').addEventListener('click', reset);
  const sampleGrid = $('#sample-grid');
  sampleGrid.addEventListener('keydown', (event) => {
    const columns = Number(getComputedStyle(sampleGrid).getPropertyValue('--sample-columns'));
    const movement = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (!movement || !event.target.dataset.log) return;
    event.preventDefault();
    const cells = [...sampleGrid.querySelectorAll('button')];
    const target = cells[cells.indexOf(event.target) + movement];
    if (!target) return;
    cells.find((cell) => cell.tabIndex === 0).tabIndex = -1;
    target.tabIndex = 0;
    target.focus();
  });
  const detailModal = $('#detail-modal');
  detailModal.addEventListener('change', (event) => {
    const select = event.target.closest('select[data-review-log]');
    const review = state.review;
    if (!select || !review || reviewSigned(review)) return;
    const { reviewLog, guardrail } = select.dataset;
    const row = review.cases.find(({ log_id, guardrail_id }) => log_id === reviewLog && guardrail_id === guardrail);
    if (!row || row.expected_decision === select.value) return;
    row.expected_decision = select.value;
    const hadSignature = Object.keys(review.signatures).length > 0;
    review.signatures = {};
    if (hadSignature) {
      render();
      detailModal.addEventListener('close', () => {
        $(`[data-review-guardrail="${guardrail}"] > .table-box button[data-log="${reviewLog}"]`)?.focus({ preventScroll: true });
      }, { once: true });
      $('#announce').textContent = 'Label updated. Previous signatures cleared.';
    }
  });
  $('main').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const { step, log, evaluation, modelLog, guardrail, regression, case: testCase, action: command } = button.dataset;
    if (log) return showLog(log, evaluation);
    if (modelLog) return showModelInput(modelLog);
    if (testCase) return showTest(regression, testCase);
    try {
      if (step !== undefined || command === 'next') {
        const destination = step === undefined ? state.step + 1 : Number(step);
        if (destination === 1 && !state.evaluation) runRelabeling();
        if (destination === 2 && !state.candidates.length) state.candidates = buildCandidates(gaps());
        if (destination === 4) createPlan();
        state.step = destination;
        sidebarToggle.setAttribute('aria-expanded', 'false');
      } else if (Object.hasOwn(handlers, command)) handlers[command](guardrail);
      else return;
      render({ focus: true });
      if (step !== undefined || command === 'next' || command === 'submit') {
        ($('#stage h2') ?? $('#stage')).scrollIntoView({ block: 'nearest' });
      }
      $('#announce').textContent = $('#stage .stage-status')?.textContent ??
        (state.release.published ? 'Published in demo.' : 'Ready to publish.');
    } catch (error) {
      showModal('Demo file validation failed', `<p class="fatal">${html(error.message)}</p>`);
    }
  });
}

if (files) {
  try {
    state = initialState();
    render();
    listen();
    $('#reset').disabled = false;
  } catch (error) {
    $('#stage').textContent = `Demo file validation failed: ${error.message}`;
  }
} else {
  $('#stage').textContent = 'demo-data.js is missing. Open index.html from the complete html_demo folder.';
}
