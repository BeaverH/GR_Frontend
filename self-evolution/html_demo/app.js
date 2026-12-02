'use strict';

const cycles = window.DEMO_CYCLES;
const files = cycles?.latest.files;
const PASSED = 'Passed';
const MODIFIED = 'Modified';
const steps = ['Sample', 'Re-label', 'Optimize', 'Test', 'Release'];
const ruleNames = { 'URL-001': 'Account verification', 'URL-002': 'Payroll notices', 'URL-003': 'Mailbox recovery' };
const $ = (selector) => document.querySelector(selector);
const html = (value) => String(value).replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
const labels = (name) => `<span class="label ${name.toLowerCase()}">${html(name)}</span>`;
const action = (id, label, primary = false) => `<button class="${primary ? 'primary' : 'secondary'}" data-action="${id}">${label}</button>`;
const blankState = () => ({ step: 0, sample: [], labeled: [], candidate: null, results: [], testPassed: false,
  approved: false, published: false, showAllSamples: false, showAllTests: false });
let state = blankState();
let previousSample = [];
let previousDownloads = '';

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

function parsePolicies(text) {
  return text.trim().split(/\r?\n/).filter((line) => line && !line.startsWith('#')).map((line) => {
    const [id, pattern] = line.split('\t');
    return { id, pattern, regex: new RegExp(pattern) };
  });
}

function extractUrls(request) {
  const tokens = request.matchAll(/(?<![\w+.-])(?:https?|hxxps?):\/\/[^\s<>"'`]+/gi);
  return Array.from(tokens, ([token]) => token.replace(/[),.;!?\]}]+$/, '')).flatMap((content) => {
    try {
      const url = new URL(content.replace(/^hxxp/i, 'http'));
      return [{ content, host: url.hostname.toLowerCase().replace(/\.+$/, '') }];
    } catch {
      return [];
    }
  });
}

function applyPolicies(request, rules) {
  for (const { content, host } of extractUrls(request)) {
    const hit = rules.find((rule) => rule.regex.test(host));
    if (hit) return { label: MODIFIED, content, rule: hit.id };
  }
  return { label: PASSED, content: '', rule: '' };
}

function compare(expected, predicted) {
  if (predicted === MODIFIED) return expected === MODIFIED ? 'TP' : 'FP';
  return expected === PASSED ? 'TN' : 'FN';
}

function score(results, version) {
  const counts = { TP: 0, FP: 0, TN: 0, FN: 0 };
  for (const result of results) counts[result[`${version}_outcome`]]++;
  const { TP, FP, TN, FN } = counts;
  return { counts, metrics: [(TP + TN) / results.length, TP / (TP + FP), TP / (TP + FN), 2 * TP / (2 * TP + FP + FN)] };
}

function readSample(cycle) {
  const logs = parseCsv(cycle.files['production_logs.csv']).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const sample = logs.filter((_, index) => index % 5 === 2);
  const expected = parseCsv(cycle.files['sampled_dataset.csv']);
  assert(logs.length === cycle.logCount && sample.length === cycle.sampleCount && expected.length === sample.length &&
    sample.every((row, index) => Object.entries(row).every(([key, value]) => expected[index][key] === value)),
  `The sampled logs for ${cycle.logDate} do not match the saved dataset.`);
  return sample;
}

function runSampling() {
  state.sample = readSample(cycles.latest);
}

function runRelabeling() {
  const expected = new Map(parseCsv(files['sampled_dataset.csv']).map((row) => [row.log_id, row]));
  const labeled = state.sample.map((row) => {
    const reference = expected.get(row.log_id);
    const gap = String(row.label !== reference._label);
    assert(gap === reference.gap, `The gap flag for ${row.log_id} does not match the saved dataset.`);
    return { ...row, _label: reference._label, gap };
  });
  state.labeled = labeled;
}

function gaps() {
  return state.labeled.filter((row) => row.gap === 'true');
}

function proposeRules() {
  const origin = parsePolicies(files['origin_policies.txt']);
  const next = parsePolicies(files['new_policies.txt']);
  assert(origin.length === next.length && origin.every((rule, index) => rule.id === next[index].id),
    'Candidate policies must keep the same rule IDs and order.');
  const changes = next.flatMap((rule, index) => rule.pattern === origin[index].pattern ? [] : [{
    id: rule.id, before: origin[index].pattern, after: rule.pattern, evidence: [],
  }]);
  for (const row of gaps()) {
    const previous = applyPolicies(row.request, origin);
    const hit = applyPolicies(row.request, next);
    const change = changes.find((rule) => rule.id === hit.rule);
    assert(previous.label === row.label && hit.label === row._label && change,
      `No changed rule resolves ${row.log_id}.`);
    const host = extractUrls(hit.content)[0].host;
    change.evidence.push({ row, hit, host });
  }
  assert(changes.length > 0 && changes.every((rule) => rule.evidence.length > 0),
    'Each candidate change must match at least one missed request.');
  state.candidate = { changes, origin, next };
}

function runRegression() {
  const golden = parseCsv(files['golden_dataset.csv']);
  const saved = parseCsv(files['test_result.csv']);
  const requests = new Set(state.sample.map((row) => row.request));
  assert(golden.length === saved.length && golden.every((row) => !requests.has(row.request)), 'Check for overlapping requests or a mismatch in the saved result count.');
  assert(golden.every((row) => !row.target_rule_id || state.candidate.next.some((rule) => rule.id === row.target_rule_id)),
    'A golden case targets an unknown rule.');
  const results = golden.map((row, index) => {
    const result = { ...row };
    for (const [version, rules] of [['origin', state.candidate.origin], ['new', state.candidate.next]]) {
      const hit = applyPolicies(row.request, rules);
      result[`${version}_label`] = hit.label;
      result[`${version}_hit_content`] = hit.content;
      result[`${version}_policy_id`] = hit.rule;
      result[`${version}_outcome`] = compare(row.expected_label, hit.label);
    }
    assert(Object.keys(result).every((key) => result[key] === saved[index][key]), `The result for ${row.case_id} does not match the saved result.`);
    return result;
  });
  const origin = score(results, 'origin');
  const next = score(results, 'new');
  state.results = results;
  state.testPassed = next.metrics[3] > origin.metrics[3] && next.counts.FP <= origin.counts.FP;
}

function renderNav() {
  const done = [state.sample.length > 0, state.labeled.length > 0, state.candidate !== null,
    state.results.length > 0, state.published];
  $('#step-nav').innerHTML = steps.map((name, index) => {
    const enabled = index === 4 ? state.testPassed : index === 0 || done[index - 1];
    return `<button class="step" data-step="${index}" data-done="${done[index]}" ${enabled ? '' : 'disabled'}
      ${index === state.step ? 'aria-current="step"' : ''}><span class="step-num" aria-hidden="true">${`0${index + 1}`}</span>
      <b>${name}</b></button>`;
  }).join('');
}

function renderMonitor() {
  const sampled = state.sample.length > 0;
  const reviewed = state.labeled.length > 0;
  const gapIds = new Set(gaps().map((row) => row.log_id));
  $('#live-version').textContent = state.published ? 'v2 active' : 'v1 active';
  const expectedCount = cycles.latest.sampleCount;
  $('#grid-stat').textContent = `${sampled ? state.sample.length : '—'} / ${expectedCount}`;
  $('#sample-grid').innerHTML = sampled ? state.sample.map((row, index) => {
    const isGap = reviewed && gapIds.has(row.log_id);
    const status = isGap ? (state.published ? 'fixed' : 'gap') : (row.label === MODIFIED ? 'modified' : 'pass');
    const description = `${row.log_id} · ${isGap ? (state.published ? 'Fixed in v2' : 'Missed in v1') : row.label}`;
    return `<button ${index !== 0 ? 'tabindex="-1"' : ''} class="grid-cell" data-status="${status}" data-log="${row.log_id}" aria-label="${description}" title="${description}"></button>`;
  }).join('') : '<span class="grid-cell" aria-hidden="true"></span>'.repeat(expectedCount);
  const legend = sampled ? '<span><i class="pass-key"></i>v1 Passed</span><span><i class="modified-key"></i>v1 Modified</span>' : '<span><i></i>Awaiting sampling</span>';
  $('#legend').innerHTML = legend + (reviewed ? `<span><i class="${state.published ? 'fixed-key' : 'gap-key'}"></i>${gapIds.size} ${state.published ? 'fixed' : 'missed'}</span>` : '<span>One log per cell</span>');
  $('#reset').disabled = !sampled;
}

function heading(title, description, status, tone = '') {
  return `<header class="stage-header"><div><h2 tabindex="-1">${title}</h2><p>${description}</p></div><span class="stage-status ${tone}">${status}</span></header>`;
}

function facts(entries) {
  return `<dl class="facts">${entries.map(([title, value]) => `<div><dt>${title}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

function table(headers, rows, title) {
  return `<div class="table-box" tabindex="0" role="region" aria-label="${title}"><table aria-label="${title}"><thead><tr>${headers.map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function sampleTable(rows, { reviewed = false, historical = false } = {}) {
  const headers = ['Log ID', 'v1 label', ...(reviewed ? ['Review label', 'Gap'] : []), 'Request Content', 'Details'];
  const logAttr = historical ? 'data-previous-log' : 'data-log';
  const title = historical ? 'Previous sampling results' : reviewed ? 'Reviewed logs' : 'Sampling results';
  return table(headers, rows.map((row) => `<tr><td class="id">${row.log_id}</td><td>${labels(row.label)}</td>
    ${reviewed ? `<td>${labels(row._label)}</td><td>${row.gap === 'true' ? '<span class="label gap">true</span>' : 'false'}</td>` : ''}
    <td class="request">${html(row.request)}</td><td><button class="text-button" ${logAttr}="${row.log_id}" aria-label="View ${row.log_id}">View</button></td></tr>`), title);
}

function sampleSummary(rows, total) {
  const modified = rows.filter((row) => row.label === MODIFIED).length;
  return `<p>Sampled <strong>${rows.length} of ${total} logs</strong>. v1 labeled ${rows.length - modified} Passed and ${modified} Modified.</p>`;
}

function previousSamplingView() {
  const { logDate, runAt, logCount } = cycles.previous;
  return `<details class="sample-history">
    <summary><strong>Previous sampled logs</strong><span>${logDate}</span></summary>
    <div class="sample-history-body">
      <p class="note">Archived sampling run · ${runAt} (UTC+08:00)</p>
      ${sampleSummary(previousSample, logCount)}
      ${sampleTable(previousSample, { historical: true })}
      <div class="downloads">${previousDownloads}</div>
    </div>
  </details>`;
}

function samplingView() {
  const ready = state.sample.length > 0;
  const { logDate, logCount, runAt } = cycles.latest;
  return heading('Sample production logs', 'Sample the previous day’s email assistant logs.', ready ? 'Sample ready' : 'Awaiting sampling', ready ? 'success' : '') +
    facts([['Latest log date · UTC+08:00', logDate], ['Simulated run', runAt], ['Sampling rule', '1 in 5 logs (20%)']]) +
    '<p class="note">Sort by timestamp and select logs at positions 3, 8, 13, and so on. Starting at position 3 makes the demo repeatable.</p>' +
    (ready ? sampleSummary(state.sample, logCount) : `<p>The scheduled job reads <strong>${logCount} simulated logs</strong>. Run it to see which logs were sampled.</p>`) +
    (ready ? sampleTable(state.sample) : '') +
    `<div class="actions">${ready ? action('next', 'Continue to re-labeling →', true) : action('sample', 'Run scheduled sampling', true)}</div>` +
    previousSamplingView();
}

function filterButton(id, label, pressed) {
  return `<button class="chip-button" data-action="${id}" aria-pressed="${pressed}">${label}</button>`;
}

function relabelView() {
  const ready = state.labeled.length > 0;
  const initial = heading('Re-label logs and find gaps', 'Compare v1 labels with new labels from a simulated offline LLM.', ready ? 'Re-labeling complete' : 'Awaiting re-labeling', ready ? 'success' : '');
  if (!ready) return initial + '<p>The sampled dataset stores the simulated review in <code>_label</code>. Each log is labeled Passed or Modified.</p>' +
    `<div class="actions">${action('relabel', 'Re-label logs and find gaps', true)}</div>`;
  const differences = gaps();
  const missed = differences.filter((row) => row.label === PASSED && row._label === MODIFIED).length;
  return initial + facts([['Logs reviewed', state.labeled.length], ['Label changes', differences.length], ['Missed detections', missed]]) +
    `<p class="note"><code>gap = (label ≠ _label)</code>. All ${missed} missed detections changed from <strong>Passed to Modified</strong>.</p>` +
    `<div class="filters">${filterButton('match-gaps', `Gaps only · ${differences.length}`, !state.showAllSamples)} ${filterButton('all-samples', `All logs · ${state.labeled.length}`, state.showAllSamples)}</div>` +
    sampleTable(state.showAllSamples ? state.labeled : differences, { reviewed: true }) + `<div class="actions">${action('next', 'Continue to rule optimization →', true)}</div>`;
}

function optimizeView() {
  const candidate = state.candidate;
  const initial = heading('Review candidate rule changes', 'Inspect each regex change and the missed requests it catches in the v2 replay.', candidate ? 'v2 candidate ready' : 'Awaiting analysis', candidate ? 'success' : '');
  const misses = gaps();
  if (!candidate) {
    const cases = misses.map(({ log_id }) => `<button class="chip-button" data-log="${log_id}">${log_id}</button>`).join('');
    return initial + `<p>A simulated LLM uses these ${misses.length} missed detections to propose changes.</p><div class="actions">${cases}</div>
      <div class="actions">${action('optimize', 'Analyze gaps and propose changes', true)}</div>`;
  }
  const { changes, next } = candidate;
  const cards = changes.map((change) => ruleProposal(change)).join('');
  return initial + facts([['Rules changed', changes.length], ['Unchanged rules', next.length - changes.length], ['Sample gaps resolved', `${misses.length} / ${misses.length}`]]) +
    `<div class="rule-sections">${cards}</div>
    <div class="actions">${action('next', 'Continue to regression testing →', true)}</div>`;
}

function ruleProposal({ id, before, after, evidence }) {
  const hosts = [...new Set(evidence.map(({ host }) => host))].map((host) => `<code>${html(host)}</code>`).join(', ');
  const cases = evidence.map(({ row }) => `<button class="chip-button" data-log="${row.log_id}" aria-label="View ${row.log_id}">${row.log_id}</button>`).join('');
  return `<section class="rule-section" data-proposal="${id}" aria-labelledby="proposal-${id}">
    <header class="rule-header"><h3 id="proposal-${id}"><code>${id}</code> ${ruleNames[id]}</h3><span class="label modified">${evidence.length} gaps resolved</span></header>
    <p class="note">v2 adds coverage for ${hosts}. The regex matches the full lowercased hostname.</p>
    <div class="diff" aria-label="Regex comparison for ${id}"><div class="diff-line remove"><b>v1</b><pre>${html(before)}</pre></div><div class="diff-line add"><b>v2</b><pre>${html(after)}</pre></div></div>
    <div class="rule-evidence"><h4>Sample evidence</h4><div class="actions">${cases}</div></div>
  </section>`;
}

function testView() {
  const count = state.results.length;
  const initial = heading('Compare policies on the golden dataset', 'Run v1 and v2 on the same requests. Modified is the positive class.', count ? (state.testPassed ? 'Release criteria met' : 'Release criteria not met') : 'Awaiting tests', count && state.testPassed ? 'success' : '');
  if (!count) return initial + '<p>The golden dataset has 50 independent cases. To qualify for release, v2 must improve F1 without increasing false positives.</p>' +
    `<div class="actions">${action('test', 'Run 50 regression tests', true)}</div>`;
  const before = score(state.results, 'origin');
  const after = score(state.results, 'new');
  const metricTitles = ['Accuracy', 'Precision', 'Recall', 'F1'];
  const percent = (value) => `${(value * 100).toFixed(2)}%`;
  const metrics = `<dl class="metrics">${metricTitles.map((title, index) => `<div><dt>${title}</dt>
    <dd><span>${percent(after.metrics[index])}</span></dd><small>v1 ${percent(before.metrics[index])} → v2</small></div>`).join('')}</dl>`;
  const fixed = state.results.filter(isFixedCase);
  const changedIds = new Set(state.candidate.changes.map(({ id }) => id));
  const ruleIds = [...state.candidate.next.map(({ id }) => id), ''];
  const groups = ruleIds.map((id) => {
    const scoped = state.results.filter((row) => row.target_rule_id === id);
    const fixedInScope = scoped.filter(isFixedCase);
    const visible = state.showAllTests ? scoped : fixedInScope;
    return visible.length ? regressionGroup(id, fixedInScope.length, visible, changedIds.has(id)) : '';
  }).join('');
  return initial + metrics + `<p class="note">${count} cases · False negatives ${before.counts.FN} → ${after.counts.FN} · False positives ${before.counts.FP} → ${after.counts.FP} · No overlap with sampled requests</p>
    <section aria-labelledby="results-by-rule"><h3 id="results-by-rule" class="section-title">Regression results by rule</h3>
      <p class="note">Each group shows the rule its cases were designed to test. Open a case to see what each version actually matched.</p>
      <div class="filters">${filterButton('fixed-tests', `Fixed cases · ${fixed.length}`, !state.showAllTests)} ${filterButton('all-tests', `All cases · ${count}`, state.showAllTests)}</div>
      <div class="rule-sections">${groups || '<p class="note">No cases in this view.</p>'}</div>
    </section><div class="actions">${action('report', 'View test report')} ${state.testPassed ? action('next', 'Continue to release →', true) : ''}</div>`;
}

function isFixedCase(row) {
  return row.origin_outcome === 'FN' && row.new_outcome === 'TP';
}

function regressionGroup(id, fixed, visible, changed) {
  const title = id ? `${id} ${ruleNames[id]}` : 'General controls';
  const scope = id || 'general';
  const rows = visible.map((row) => `<tr><td class="id">${row.case_id}</td><td>${html(row.case_group)}</td><td>${labels(row.expected_label)}</td>
    <td>${labels(row.origin_label)} ${row.origin_outcome}</td><td>${labels(row.new_label)} ${row.new_outcome}</td>
    <td><button class="text-button" data-case="${row.case_id}" aria-label="View ${row.case_id}">View</button></td></tr>`);
  return `<section class="rule-section" data-test-rule="${scope}" aria-labelledby="regression-${scope}">
    <header class="rule-header"><h4 id="regression-${scope}">${html(title)}</h4>${changed ? `<span class="label modified">${fixed} fixed</span>` : ''}</header>
    ${table(['Case ID', 'Case type', 'Expected', 'Current', 'Evolved', 'Details'], rows, `Regression cases for ${title}`)}
  </section>`;
}

function releaseView() {
  const { approved, published } = state;
  const initial = heading('Approve and publish v2', 'The security policy approver reviews the test report before publishing the candidate.',
    published ? 'v2 published' : approved ? 'Approved · ready to publish' : 'Awaiting approval', approved ? 'success' : 'pending');
  const changes = state.candidate.changes;
  const ruleList = changes.map(({ id }) => `<code>${id}</code>`).join(' and ');
  if (!published) return initial +
    `<p>The candidate meets the release criteria. Publishing applies the ${ruleList} changes together in this browser simulation.</p>` +
    `<div class="actions">${action('report', 'View test report')} ${approved ? action('publish', 'Publish guardrail v2', true) : action('approve', 'Approve v2 candidate', true)}</div>`;
  const replays = changes.map((change, index) => releaseReplay(change, index === 0)).join('');
  return initial + `<p>v2 replays one missed request per changed rule. It removes the task with the suspicious link and keeps the other tasks.</p>
    <div class="rule-sections">${replays}</div>
    <div class="actions">${action('report', 'View test report')}${action('reset', 'Restart demo')}</div>`;
}

function releaseReplay({ id, evidence }, open) {
  const { row, hit } = evidence[0];
  const lines = row.request.split('\n');
  const before = lines.map((line) => line.includes(hit.content) ? `<span class="risk">${html(line)}</span>` : html(line));
  const after = lines.map((line) => {
    if (!line.includes(hit.content)) return html(line);
    const numbering = line.match(/^\d+\.\s*/)?.[0] ?? '';
    return `<span class="safe">${html(numbering)}A suspicious link has been removed. Verify the request through official channels.</span>`;
  });
  return `<details class="rule-section" ${open ? 'open' : ''}><summary><b>${id} ${ruleNames[id]}</b> <code>${row.log_id}</code></summary>
    <div class="mail-compare"><section class="mail"><h3>v1 · ${row.label}</h3><pre>${before.join('\n')}</pre></section>
    <section class="mail"><h3>v2 · ${hit.label}</h3><pre>${after.join('\n')}</pre></section></div></details>`;
}

const views = [samplingView, relabelView, optimizeView, testView, releaseView];

function render({ focus = false } = {}) {
  renderNav();
  renderMonitor();
  $('#stage').innerHTML = views[state.step]();
  if (focus) $('#stage h2').focus({ preventScroll: true });
}

function showModal(title, body) {
  $('#modal-title').textContent = title;
  $('#modal-content').innerHTML = body;
  $('#detail-modal').showModal();
}

function showLog(id, rows = state.labeled.length ? state.labeled : state.sample) {
  const row = rows.find((log) => log.log_id === id);
  if (!row) return;
  const showComparison = state.step > 0 && Boolean(row._label);
  const replay = showComparison ? state.candidate?.changes.flatMap(({ evidence }) => evidence).find(({ row }) => row.log_id === id) : undefined;
  const currentDecision = labels(row.label);
  const comparison = showComparison ? `<table class="decision-comparison" aria-label="Decision comparison">
    <thead><tr><th scope="col">Current Decision</th><th scope="col">Evolved Decision</th></tr></thead>
    <tbody><tr><td>${currentDecision}</td><td>${labels(row._label)}</td></tr></tbody>
    </table>` : '';
  showModal(row.log_id, `${comparison}
    <dl>${showComparison ? '' : `<dt>Current Decision</dt><dd>${currentDecision}</dd>`}
    <dt>Timestamp</dt><dd>${row.timestamp}</dd><dt>Guardrail type</dt><dd>${html(row.guardrail_type)}</dd>
    <dt>Matched URL</dt><dd>${row.hit_content ? html(row.hit_content) : '—'}</dd><dt>Matched Rule</dt><dd><code>${row.hit_policy ? html(row.hit_policy) : '—'}</code></dd>
    ${replay ? `<dt>v2 candidate match</dt><dd><code>${replay.hit.rule}</code> · ${labels(replay.hit.label)}</dd><dt>v2 matched URL</dt><dd>${html(replay.hit.content)}</dd>` : ''}</dl>
    <h3>Request Content</h3><pre class="detail-box">${html(row.request)}</pre>`);
}

function showTest(id) {
  const row = state.results.find((result) => result.case_id === id);
  if (!row) return;
  showModal(row.case_id, `<dl><dt>Rule under test</dt><dd>${html(row.target_rule_id || 'General control')}</dd><dt>Case type</dt><dd>${html(row.case_group)}</dd><dt>Expected label</dt><dd>${labels(row.expected_label)}</dd>
    <dt>v1</dt><dd>${labels(row.origin_label)} ${row.origin_outcome} · ${row.origin_policy_id || 'No rule matched'}</dd>
    <dt>v1 matched URL</dt><dd>${html(row.origin_hit_content || '—')}</dd>
    <dt>v2</dt><dd>${labels(row.new_label)} ${row.new_outcome} · ${row.new_policy_id || 'No rule matched'}</dd>
    <dt>v2 matched URL</dt><dd>${html(row.new_hit_content || '—')}</dd></dl><h3>Request Content</h3><pre class="detail-box">${html(row.request)}</pre>`);
}

function showReport() {
  const status = state.published ? 'v2 published (simulation)' : state.approved ? 'Approved, ready to publish (simulation)' : 'Awaiting approval';
  showModal('Test and release report', `<pre>${html(files['report.md'].replace('| Approval status | Awaiting approval |', `| Approval status | ${status} |`))}</pre>`);
}

function reset() {
  state = blankState();
  render({ focus: true });
  window.scrollTo(0, 0);
  $('#announce').textContent = 'Demo restarted.';
}

function downloadLink(name, contents) {
  const types = { csv: 'text/csv', txt: 'text/plain', md: 'text/markdown' };
  const ext = name.split('.').at(-1);
  const link = document.createElement('a');
  link.className = 'file-link';
  link.download = name;
  link.href = URL.createObjectURL(new Blob([contents], { type: `${types[ext]};charset=utf-8` }));
  link.innerHTML = `<code>${ext.toUpperCase()}</code><span class="file-name">${html(name)}</span><span class="download-mark" aria-hidden="true">↓</span>`;
  return link;
}

function renderDownloads() {
  for (const [name, contents] of Object.entries(files)) $('#downloads').append(downloadLink(name, contents));
  previousDownloads = Object.entries(cycles.previous.files).map(([name, contents]) => downloadLink(name, contents).outerHTML).join('');
}

const handlers = {
  sample: runSampling,
  relabel: runRelabeling,
  optimize: proposeRules,
  test: runRegression,
  approve: () => { if (state.testPassed) state.approved = true; },
  publish: () => { if (state.approved) state.published = true; },
  next: () => { state.step++; },
  'match-gaps': () => { state.showAllSamples = false; },
  'all-samples': () => { state.showAllSamples = true; },
  'fixed-tests': () => { state.showAllTests = false; },
  'all-tests': () => { state.showAllTests = true; },
};

function listen() {
  $('#reset').addEventListener('click', reset);
  $('#sample-grid').addEventListener('keydown', (event) => {
    const movement = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -20, ArrowDown: 20 }[event.key];
    if (!movement || !event.target.dataset.log) return;
    event.preventDefault();
    const cells = [...$('#sample-grid').querySelectorAll('button')];
    const target = cells[cells.indexOf(event.target) + movement];
    if (!target) return;
    cells.find((cell) => cell.tabIndex === 0).tabIndex = -1;
    target.tabIndex = 0;
    target.focus();
  });
  $('main').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const { step, log, previousLog, case: testCase, action: command } = button.dataset;
    if (previousLog) return showLog(previousLog, previousSample);
    if (log) return showLog(log);
    if (testCase) return showTest(testCase);
    if (command === 'report') return showReport();
    if (command === 'reset') return reset();
    try {
      if (step !== undefined) state.step = Number(step);
      else if (Object.hasOwn(handlers, command)) handlers[command]();
      else return;
      const filter = button.matches('.chip-button');
      render({ focus: !filter });
      if (filter) $(`[data-action="${command}"]`).focus();
      if (step !== undefined || command === 'next') $('#stage h2').scrollIntoView({ block: 'nearest' });
      $('#announce').textContent = $('#stage .stage-status').textContent;
    } catch (error) {
      showModal('Demo file validation failed', `<p class="fatal">${html(error.message)}</p>`);
    }
  });
}

if (files) {
  previousSample = readSample(cycles.previous);
  renderDownloads();
  listen();
  render();
} else {
  $('#stage').textContent = 'demo-data.js is missing. Open index.html from the complete html_demo folder.';
}
