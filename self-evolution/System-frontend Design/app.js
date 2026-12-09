'use strict';

const {
  THRESHOLD, identities, measurementStates, sampleCount, samplingRate,
  seed, policyById, sampleRows, reportRows, score, regex,
} = window.EnhancementFixtures;

const roots = { measurements: '/Guardrails/Measurement Log', tasks: '/Guardrails/Enhancement' };
const storageKey = 'guardrail-studio-enhancement-operations-v1';
const PAGE_SIZE = 10;
const STEP_MS = 950;
const taskProgress = ['New', 'Enhancing', 'Testing'];
const state = loadState();
const main = document.getElementById('main');
const dialog = document.getElementById('dialog');
const identitySelect = document.getElementById('identity');
const escape = (value = '') => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const asPercent = value => `${(value * 100).toFixed(2)}%`;
const dateFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', day: '2-digit', month: 'short', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' });
const formatDate = value => dateFormat.format(new Date(value));
const formatTime = value => timeFormat.format(new Date(value));
const dateCell = value => `${formatDate(value)}<small>${formatTime(value)} CST</small>`;
const dateTime = value => `${formatDate(value)}, ${formatTime(value)} CST`;
const who = id => identities.find(person => person.id === id);
const actor = () => who(state.identity) ?? identities[0];
const measurementFor = task => state.measurements.find(item => item.id === task.measurementId);
const taskFor = request => state.tasks.find(item => item.id === request.taskId);
const measurementStatus = item => item.status ?? (item.triggered ? measurementStates.triggered : measurementStates.passed);
const measurementInProgress = item => measurementStates.progress.includes(measurementStatus(item));
const mayRequestSignoff = task => task?.status === 'Review Ready' && actor().role === 'CU Reviewer';
const mayDiscard = task => task && task.status !== 'Discarded' && actor().role === 'CU Reviewer';
const taskId = item => `ENH-${item.id}`;
const measurementId = item => `MSR-${item.id}`;
const requestId = item => `SO-${String(item.id).padStart(4, '0')}`;
const measurementPath = item => `${roots.measurements}/Measure Record ${item.id}`;
const taskPath = item => `${roots.tasks}/Task ${item.id}`;
const requestsPath = `${roots.tasks}/Sign-off Requests`;
const requestDetailPrefix = `${roots.tasks}/SignOff Request `;
const requestPath = item => `${requestDetailPrefix}${requestId(item)}`;
const reportPath = (task, report) => `${taskPath(task)}/Regression Report ${report.id}`;
const routeLink = (path, filters = {}) => {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== '' && value != null));
  return `#${encodeURI(path)}${query.size ? `?${query}` : ''}`;
};
let activeRoute;
let toastTimer;
let progressTimer;

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (saved?.version === 1 && Array.isArray(saved.measurements) && Array.isArray(saved.tasks) && Array.isArray(saved.requests)) {
      for (const item of saved.measurements) {
        if (item.source === 'Scheduled') item.source = 'Auto';
      }
      for (const task of saved.tasks) {
        if (task.status === 'Sign-off Requested') task.status = 'Signoff Requested';
      }
      return saved;
    }
  } catch {
    // The in-page prototype remains available when file storage is unavailable.
  }
  return seed();
}

function saveState() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Keep in-page state if storage is unavailable.
  }
}

function flash(message) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function readRoute() {
  const [pathname = '', search = ''] = location.hash.slice(1).split('?');
  let path;
  try {
    path = pathname ? decodeURI(pathname) : roots.tasks;
  } catch {
    path = roots.tasks;
  }
  return { path, filters: Object.fromEntries(new URLSearchParams(search)) };
}

function navigate(path, filters) {
  const next = routeLink(path, filters);
  if (location.hash === next) render();
  else location.hash = next;
}

function badge(text) {
  const tone = ({
    'Review Ready': 'green', Passed: 'green', Approved: 'green', 'CR ready': 'green', 'Gate passed': 'green',
    'Signoff Requested': 'amber', 'Pending approval': 'amber', Discarded: 'neutral', Blocked: 'red',
    'Below gate': 'amber', 'Enhancement Raised': 'amber', Initializing: 'progress', Sampling: 'progress', Evaluating: 'progress',
    Testing: 'progress', Enhancing: 'progress', New: 'neutral',
  })[text] ?? 'neutral';
  return `<span class="badge ${tone}">${escape(text)}</span>`;
}

function buttonLink(path, label, { primary = false, filters } = {}) {
  return `<a class="button ${primary ? 'primary' : 'secondary'}" href="${routeLink(path, filters)}">${escape(label)}</a>`;
}

const action = (label, name, id, tone = 'primary', disabled = false) =>
  `<button type="button" class="button ${tone}" data-action="${name}"${id == null ? '' : ` data-id="${escape(id)}"`}${disabled ? ' disabled' : ''}>${escape(label)}</button>`;

function crumbs(items) {
  return `<nav class="crumbs" aria-label="Breadcrumb"><span>Guardrails</span>${items.map(([name, path]) =>
    path ? `<a href="${routeLink(path)}">${escape(name)}</a>` : `<span aria-current="page">${escape(name)}</span>`).join('')}</nav>`;
}

function heading(title, description, { tools = '', meta = '' } = {}) {
  return `<header class="page-head"><div><h1>${escape(title)}</h1>${meta}${description ? `<p>${escape(description)}</p>` : ''}</div>
    ${tools ? `<div class="head-actions">${tools}</div>` : ''}</header>`;
}

function table(columns, rows, title, message = 'No records match these filters.') {
  const header = columns.map(name => `<th scope="col">${escape(name)}</th>`).join('');
  const body = rows.length ? rows.map(cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('') :
    `<tr><td class="empty" colspan="${columns.length}">${escape(message)}</td></tr>`;
  return `<div class="table-scroll" role="region" aria-label="${escape(title)}" tabindex="0"><table>
    <thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function paged(items, columns, toRow, title, message) {
  const { path, filters } = activeRoute;
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const requested = Number(filters.page);
  const page = Math.min(pages, Number.isInteger(requested) && requested > 0 ? requested : 1);
  const start = (page - 1) * PAGE_SIZE;
  const rows = items.slice(start, start + PAGE_SIZE).map(toRow);
  const link = (label, destination, current = false) => `<a aria-label="${escape(label)}" ${current ? 'aria-current="page"' : ''}
    href="${routeLink(path, { ...filters, page: destination === 1 ? '' : destination })}">${escape(label)}</a>`;
  const numbered = Array.from({ length: pages }, (_, index) => index + 1)
    .filter(number => number === 1 || number === pages || Math.abs(number - page) <= 1)
    .map(number => link(String(number), number, number === page)).join('');
  return table(columns, rows, title, message) + `<div class="table-footer">
    <span>${items.length ? `${start + 1}–${Math.min(start + PAGE_SIZE, items.length)} of ${items.length} records` : '0 records'}</span>
    ${pages > 1 ? `<nav class="pagination" aria-label="Pagination">${page > 1 ? link('Previous', page - 1) : ''}
      ${numbered}${page < pages ? link('Next', page + 1) : ''}</nav>` : ''}</div>`;
}

function tabs(path, current, entries) {
  return `<nav class="tabs" aria-label="Record sections">${entries.map(([key, name]) =>
    `<a href="${routeLink(path, { tab: key === entries[0][0] ? '' : key })}" ${current === key ? 'aria-current="page"' : ''}>${escape(name)}</a>`).join('')}</nav>`;
}

function facts(entries) {
  return `<dl class="facts">${entries.map(([name, value]) => `<div><dt>${escape(name)}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

function section(title, content, tools = '') {
  return `<section class="panel"><header class="panel-head"><h2>${escape(title)}</h2>${tools}</header>${content}</section>`;
}

function listControls(searchLabel, placeholder, extra = '') {
  return `<form class="list-tools" data-form="filter">
    <label class="search"><span class="sr-only">${escape(searchLabel)}</span><input type="search" name="q"
      placeholder="${escape(placeholder)}" value="${escape(activeRoute.filters.q ?? '')}"></label>
    <button type="submit" class="button secondary">Search</button>${extra}</form>`;
}

function matchesQuery(values) {
  const query = (activeRoute.filters.q ?? '').trim().toLowerCase();
  return !query || values.some(value => String(value).toLowerCase().includes(query));
}

function sortRecent(items) {
  return [...items].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id);
}

function renderNavigation() {
  const { path } = activeRoute;
  const item = (label, href, selected) => `<a class="nav-item" href="${routeLink(href)}" ${selected ? 'aria-current="page"' : ''}>${label}</a>`;
  const group = (title, href, icon, selected, items) => `<div class="nav-group ${selected ? 'selected' : ''}">
    <a class="nav-section" href="${routeLink(href)}" ${selected ? 'aria-current="location"' : ''}><span class="nav-icon ${icon}" aria-hidden="true"></span>${title}</a>
    <div class="nav-items">${items}</div></div>`;
  const run = `${roots.measurements}/Run`;
  const inRequests = path.startsWith(requestsPath) || path.startsWith(requestDetailPrefix);
  document.getElementById('navigation').innerHTML =
    group('Measurement', roots.measurements, 'measurement-icon', path.startsWith(roots.measurements),
      item('Measurement records', roots.measurements, path.startsWith(roots.measurements) && path !== run) +
      item('Run measurement', run, path === run)) +
    group('Enhancement', roots.tasks, 'enhancement-icon', path.startsWith(roots.tasks),
      item('Enhancement tasks', roots.tasks, path.startsWith(roots.tasks) && !inRequests) +
      item('Sign-off requests', requestsPath, inRequests));
}

function taskList() {
  const onlyReady = activeRoute.filters.ready === '1';
  const statuses = ['Review Ready', 'Signoff Requested', 'Approved'];
  const counts = statuses.map(status => [status, state.tasks.filter(item => item.status === status).length]);
  const filtered = sortRecent(state.tasks).filter(task => {
    const policy = policyById(task.policyId);
    return (!onlyReady || task.status === 'Review Ready') && matchesQuery([taskId(task), policy.name, policy.guardrail, task.status, policy.id, 'Regex']);
  });
  const controls = listControls('Search enhancement tasks', 'Search policy, task ID, or guardrail',
    `<label class="check"><input type="checkbox" name="ready" value="1" ${onlyReady ? 'checked' : ''}> Review Ready only</label>`);
  return crumbs([['Enhancement']]) + heading('Enhancements', 'Review candidate policy changes and track them through sign-off.', {
    tools: buttonLink(roots.measurements, 'Measurement records ↗'),
  }) + `<div class="queue-strip">${counts.map(([label, count]) => `<div><span>${badge(label)}</span><strong>${count}</strong></div>`).join('')}</div>` +
    section('Enhancement tasks', controls + paged(filtered,
      ['Enhancement task', 'Sampled decision', 'Evaluated decision', 'Status', 'Action'], (task) => {
        const policy = policyById(task.policyId);
        return [
          `<a class="record-name" href="${routeLink(taskPath(task))}">${escape(policy.name)}</a>
          <small>${escape(policy.guardrail)} <span class="separator">·</span> Regex</small>
          <small><code>${taskId(task)}</code> <span class="separator">·</span> ${dateTime(task.at)}</small>`,
          badge('Passed'), badge('Blocked'), badge(task.status),
          `<a class="row-action" href="${routeLink(taskPath(task))}" aria-label="View ${taskId(task)}">View <span aria-hidden="true">→</span></a>`,
        ];
      }, 'Enhancement tasks'));
}

function measurementList() {
  const items = sortRecent(state.measurements).filter(item => matchesQuery([
    measurementId(item), item.source, measurementStatus(item),
    policyById(item.policyId).name, formatDate(item.at),
  ]));
  return crumbs([['Measurement']]) + heading('Measurement records', 'Daily measurements run at 02:00 CST. Inspect sampled logs and model replay results.', {
    tools: buttonLink(`${roots.measurements}/Run`, 'Run measurement', { primary: true }),
  }) + section('Measurements', listControls('Search measurements', 'Search measurement ID, result, or policy') + paged(items,
    ['Measurement', 'Run at (CST)', 'Type', 'Samples', 'F1', 'Status', 'Action'], item => {
      const result = measurementStatus(item);
      const pending = measurementInProgress(item);
      return [`<a class="record-name" href="${routeLink(measurementPath(item))}">${measurementId(item)}</a>
        <small>${escape(policyById(item.policyId).name)}</small>`, dateCell(item.at), escape(item.source),
        pending && result !== 'Evaluating' ? '—' : String(sampleCount),
        pending ? '—' : `<strong class="number">${asPercent(score(sampleRows(item), 'decision').f1)}</strong>`, badge(result),
        `<a class="row-action" href="${routeLink(measurementPath(item))}" aria-label="View ${measurementId(item)}">View <span aria-hidden="true">→</span></a>`];
    }, 'Measurement records'));
}

function manualMeasurement() {
  return crumbs([['Measurement records', roots.measurements], ['Run measurement']]) +
    heading('Run measurement', 'Start a one-off measurement using the daily sampling configuration.') +
    section('Sampling configuration', facts([['Lookback window', 'Past 24 hours'], ['Policy type', 'Regex'],
      ['Sampling rate', `${Math.round(samplingRate * 100)}%`], ['Replay model', 'External evaluation model'], ['Enhancement threshold', `F1 below ${Math.round(THRESHOLD * 100)}%`]]) +
      `<form class="panel-actions" data-form="run"><button type="submit" class="button primary">Run measurement</button>
      ${buttonLink(roots.measurements, 'Cancel')}</form>`);
}

function rowDetail(row) {
  return `<button class="link-button" type="button" data-action="request-content" data-id="${escape(row.id)}"
    data-request="${escape(row.request)}" aria-label="View content for ${escape(row.id)}">View content</button>`;
}

function sourceTable(rows, mode) {
  const replay = mode === 'replay';
  const discrepancy = mode === 'differences';
  const columns = ['Log ID', replay ? 'Sampled at (CST)' : 'Logged at (CST)',
    mode === 'expected' ? 'Expected decision' : 'Sampled decision',
    ...(replay || discrepancy ? ['Evaluated decision', 'Outcome'] : []), 'Request content', 'Details'];
  return paged(rows, columns, (row) => [
    `<code>${row.id}</code>`, dateCell(row.at), badge(mode === 'expected' ? row.expected : row.decision),
    ...(replay || discrepancy ? [
      badge(row.expected), row.decision === row.expected ? 'Match' : `<span class="comparison-error">False negative</span>`,
    ] : []),
    `<span class="truncate" title="${escape(row.request)}">${escape(row.request)}</span>`, rowDetail(row),
  ], replay ? 'Replay records' : discrepancy ? 'Discrepancy set' : 'Sample results',
  'No discrepancies were found in this measurement.');
}

function scoreStrip(scores) {
  return `<div class="score-strip">${[
    ['F1 score', scores.f1], ['Accuracy', scores.accuracy], ['Precision', scores.precision],
    ['Recall', scores.recall], ['Specificity', scores.specificity],
  ].map(([name, value], index) => `<div class="${index === 0 ? 'score-primary' : ''}">
    <span>${name}</span><strong>${asPercent(value)}</strong>${index === 0 ? '<small>95% threshold</small>' : ''}</div>`).join('')}</div>`;
}

function measurementView(item) {
  const policy = policyById(item.policyId);
  const rows = sampleRows(item);
  const differences = rows.filter(row => row.decision !== row.expected);
  const scores = score(rows, 'decision');
  const outcome = measurementStatus(item);
  const pending = measurementInProgress(item);
  const options = [['overview', 'Measurement result'], ['differences', pending ? 'Discrepancy set' : `Discrepancy set (${differences.length})`],
    ['sampling', 'Sampling records'], ['replay', 'Replay records']];
  const tab = options.some(([key]) => key === activeRoute.filters.tab) ? activeRoute.filters.tab : 'overview';
  const related = state.tasks.find(task => task.id === item.taskId);
  let body;
  if (pending && !(outcome === 'Evaluating' && tab === 'sampling')) {
    body = section('Measurement progress', `<p class="panel-note" role="status">${{
      Initializing: 'Preparing the measurement window.', Sampling: 'Sampling Regex evaluations from the last 24 hours.',
      Evaluating: 'Replaying sampled logs with the external evaluation model.',
    }[outcome]}</p>`);
  } else if (tab === 'overview') {
    body = section('Evaluation outcome', scoreStrip(scores) + `<p class="panel-note">${differences.length} false negatives across ${rows.length} samples. F1 ${item.triggered ? 'fell below' : 'met'} the 95% enhancement threshold.</p>`) +
      section('Confusion matrix', facts([['True positive', scores.matrix.TP], ['False positive', scores.matrix.FP],
        ['True negative', scores.matrix.TN], ['False negative', scores.matrix.FN]]));
  } else {
    const title = { differences: 'Discrepancy set', sampling: 'Sampling records', replay: 'Replay records' }[tab];
    const detail = tab === 'sampling' ? facts([['Window start (CST)', dateTime(Date.parse(item.at) - 86_400_000)],
      ['Window end (CST)', dateTime(item.at)], ['Sampled / eligible', `${sampleCount} / ${Math.round(sampleCount / samplingRate).toLocaleString('en-US')}`], ['Policy type', 'Regex']]) : tab === 'replay'
      ? facts([['Replay model', 'External evaluation model'], ['Records replayed', rows.length],
        ['Replay timestamp', dateTime(item.completedAt ?? (item.source === 'Manual' ? item.at : Date.parse(item.at) + 12 * 60_000))]]) : '';
    body = section(title, detail + sourceTable(tab === 'differences' ? differences : rows, tab));
  }
  return crumbs([['Measurement records', roots.measurements], [measurementId(item)]]) +
    heading(`Measurement ${measurementId(item)}`, `${policy.name} · ${dateTime(item.at)}`, {
      meta: `<div class="head-meta">${badge(outcome)}<span>${escape(item.source)} run</span></div>`,
      tools: related ? buttonLink(taskPath(related), `View ${taskId(related)} ↗`) : '',
    }) + tabs(measurementPath(item), tab, options) + body;
}

function reportScores(task, report) {
  const rows = reportRows(measurementFor(task), report);
  return { ...rows, current: score(rows.all, 'decision'), next: score(rows.all, 'candidate') };
}

function reportListing(task) {
  const reports = [...task.reports].reverse();
  return section('Regression test history', table(['Report', 'Tested at (CST)', 'Round', 'Candidate F1', 'Gate', 'Action'],
    reports.map(report => {
      const { next } = reportScores(task, report);
      return [`<a class="record-name" href="${routeLink(reportPath(task, report))}">${escape(report.id)}</a>`, dateCell(report.at),
        String(report.round), asPercent(next.f1), badge(next.f1 >= THRESHOLD ? 'Gate passed' : 'Below gate'),
        `<a class="row-action" href="${routeLink(reportPath(task, report))}" aria-label="View ${escape(report.id)}">View <span aria-hidden="true">→</span></a>`];
    }), 'Regression test reports', 'No regression reports are available yet.'));
}

function taskView(task) {
  const measurement = measurementFor(task);
  const policy = policyById(task.policyId);
  const options = [['overview', 'Overview'], ['sampled', 'Sampled results'], ['expected', 'Expected results'], ['reports', 'Regression reports']];
  const tab = options.some(([key]) => key === activeRoute.filters.tab) ? activeRoute.filters.tab : 'overview';
  const rows = sampleRows(measurement);
  const differences = rows.filter(row => row.decision !== row.expected);
  const latest = task.reports.at(-1);
  const passing = [...task.reports].reverse().find(report => reportScores(task, report).next.f1 >= THRESHOLD);
  const request = state.requests.find(item => item.id === task.requestId);
  const tools = (request ? buttonLink(requestPath(request), 'View sign-off request ↗') : '') +
    action('Discard', 'discard-form', task.id, 'danger-outline', !mayDiscard(task)) +
    action('Request SignOff', 'signoff-form', task.id, 'primary', !mayRequestSignoff(task));
  let body;
  if (tab === 'reports') {
    body = reportListing(task);
  } else if (tab === 'sampled' || tab === 'expected') {
    body = section(tab === 'sampled' ? 'Sampled results' : 'Expected results', sourceTable(rows, tab));
  } else {
    const candidate = task.status === 'New' || (task.status === 'Discarded' && !task.reports.length)
      ? `<p class="panel-note">${task.status === 'New' ? 'Candidate policy pending.' : 'No candidate policy was recorded.'}</p>` :
      `<div class="policy-code candidate"><span>Candidate policy · v2</span><pre>${escape(regex(policy, true))}</pre></div>`;
    body = section('Task details', facts([['Measurement', `<a href="${routeLink(measurementPath(measurement))}">${measurementId(measurement)} ↗</a>`],
      ['Decision discrepancy', 'Passed → Blocked'], ['Affected samples', differences.length], ['Regression rounds', task.reports.length],
      ['Policy type', 'Regex'], ['Policy ID', `<code>${policy.id}</code>`]])) +
      (task.discardReason ? section('Discard reason', `<p class="panel-note">${escape(task.discardReason)}</p>`) : '') +
      section('Latest proposal', `<p class="panel-note">${task.status === 'New' ? 'Awaiting analysis of the discrepancy set.' :
        task.status === 'Discarded' && !task.reports.length ? 'Task stopped before a regression report was recorded.' :
        'Cover the alternate hostname using an exact match. Approved internal hostnames continue to pass.'}</p>
      <div class="code-comparison"><div class="policy-code"><span>Sampled policy · v1</span><pre>${escape(regex(policy, false))}</pre></div>${candidate}</div>`,
      passing ? buttonLink(reportPath(task, passing), 'View passing report') : latest ? buttonLink(reportPath(task, latest), 'View latest report') : '') +
      section('Decision discrepancy', sourceTable(differences, 'differences'));
  }
  return crumbs([['Enhancements', roots.tasks], [taskId(task)]]) +
    heading(policy.name, `${policy.guardrail} · ${dateTime(task.at)}`, {
      meta: `<div class="head-meta"><code>${taskId(task)}</code>${badge(task.status)}${task.status === 'Approved' ? badge('CR ready') : ''}</div>`, tools,
    }) + tabs(taskPath(task), tab, options) + body;
}

const reportMetrics = [['Accuracy', 'accuracy'], ['Precision', 'precision'], ['Recall', 'recall'], ['Specificity', 'specificity'], ['F1 score', 'f1']];

function regressionView(task, report) {
  const scores = reportScores(task, report);
  const passed = scores.next.f1 >= THRESHOLD;
  const options = [['overview', 'Metrics'], ['discrepancies', `Discrepancy Set (${scores.discrepancies.length})`],
    ['golden', `Golden Dataset (${scores.golden.length})`]];
  const tab = options.some(([key]) => key === activeRoute.filters.tab) ? activeRoute.filters.tab : 'overview';
  const measure = measurementFor(task);
  let body;
  if (tab === 'overview') {
    body = section('Evaluation metrics', scoreStrip(scores.next) +
      table(['Metric', 'Current policy', 'Candidate policy', 'Change'], reportMetrics.map(([label, key]) => {
        const change = (scores.next[key] - scores.current[key]) * 100;
        return [escape(label), asPercent(scores.current[key]), `<strong class="number">${asPercent(scores.next[key])}</strong>`,
          `<span class="${change > 0 ? 'gain' : ''}">${change > 0 ? '+' : ''}${change.toFixed(2)} pp</span>`];
      }), 'Current versus candidate metrics')) +
      section('Datasets', facts([['Sample replay', `<a href="${routeLink(measurementPath(measure), { tab: 'replay' })}">${sampleCount} sampled logs ↗</a>`],
        ['Discrepancy Set', `<a href="${routeLink(reportPath(task, report), { tab: 'discrepancies' })}">${scores.discrepancies.length} cases ↗</a>`],
        ['Golden Dataset', `<a href="${routeLink(reportPath(task, report), { tab: 'golden' })}">${scores.golden.length} cases ↗</a>`]]));
  } else {
    const title = tab === 'golden' ? 'Golden Dataset' : 'Discrepancy Set';
    body = section(title, paged(scores[tab], ['Case ID', 'Expected', 'Current policy', 'Candidate policy', 'Outcome', 'Request content', 'Details'],
      (row) => [`<code>${row.id}</code>`, badge(row.expected), badge(row.decision), badge(row.candidate),
        row.candidate === row.expected ? 'Match' : '<span class="comparison-error">False negative</span>',
        `<span class="truncate" title="${escape(row.request)}">${escape(row.request)}</span>`, rowDetail(row)], title));
  }
  return crumbs([['Enhancements', roots.tasks], [taskId(task), taskPath(task)], [report.id]]) +
    heading('Regression test report', `${policyById(task.policyId).name} · ${dateTime(report.at)} · Production engine replay`, {
      meta: `<div class="head-meta"><code>${report.id}</code>${badge(passed ? 'Gate passed' : 'Below gate')}<span>Round ${report.round}</span></div>`,
      tools: buttonLink(taskPath(task), 'All regression reports', { filters: { tab: 'reports' } }),
    }) + tabs(reportPath(task, report), tab, options) + body;
}

function signoffList() {
  const mine = activeRoute.filters.mine === '1';
  const items = sortRecent(state.requests).filter(request =>
    (!mine || request.approver === actor().id) && matchesQuery([
      requestId(request), who(request.approver).name, request.status, policyById(taskFor(request).policyId).name,
    ]));
  return crumbs([['Enhancement', roots.tasks], ['Sign-off requests']]) +
    heading('Sign-off requests', 'Review submitted policy changes and track approval decisions.') +
    section('Requests', listControls('Search sign-off requests', 'Search request, policy, or approver',
      `<label class="check"><input type="checkbox" name="mine" value="1" ${mine ? 'checked' : ''}> Assigned to me</label>`) +
      paged(items, ['Request', 'Requested by', 'Approver', 'Submitted at (CST)', 'Status', 'Action'], request => {
        const task = taskFor(request);
        return [`<a class="record-name" href="${routeLink(requestPath(request))}">${requestId(request)}</a>
          <small>${escape(policyById(task.policyId).name)} · ${taskId(task)}</small>`,
          escape(who(request.requester).name), escape(who(request.approver).name), dateCell(request.at), badge(request.status),
          `<a class="row-action" href="${routeLink(requestPath(request))}" aria-label="View ${requestId(request)}">View <span aria-hidden="true">→</span></a>`];
      }, 'Sign-off requests'));
}

function requestView(request) {
  const task = taskFor(request);
  const policy = policyById(task.policyId);
  const mayApprove = request.status === 'Pending approval' && task.status === 'Signoff Requested' && request.approver === actor().id;
  const report = task.reports.at(-1);
  const actions = request.status === 'Approved' ? action('Export CR artifact', 'export', request.id, 'secondary')
    : mayApprove ? action('Approve', 'approve', request.id) : '';
  return crumbs([['Sign-off requests', requestsPath], [requestId(request)]]) +
    heading(`Sign-off request ${requestId(request)}`, policy.name, {
      meta: `<div class="head-meta">${badge(request.status)}${request.status === 'Approved' ? badge('CR ready') : ''}</div>`,
      tools: actions,
    }) +
    section('Request details', facts([['Enhancement task', `<a href="${routeLink(taskPath(task))}">${taskId(task)} ↗</a>`],
      ['Requested by', escape(who(request.requester).name)], ['Assigned approver', escape(who(request.approver).name)],
      ['Submitted at', dateTime(request.at)], ...(request.approvedAt ? [['Approved at', dateTime(request.approvedAt)]] : []),
      ['Regression report', `<a href="${routeLink(reportPath(task, report))}">${report.id} ↗</a>`]]) +
      (request.comment ? `<p class="panel-note user-comment"><strong>Comment</strong>${escape(request.comment)}</p>` : '') +
      (request.status === 'Pending approval' && !mayApprove ? `<p class="panel-note">${escape(who(request.approver).name)} can approve this request.</p>` : ''),
      action('Trace measurement and task', 'trace-request', request.id, 'secondary')) +
    section('Candidate policy', `<div class="single-code"><div class="policy-code candidate"><span>Candidate policy · v2</span>
      <pre>${escape(regex(policy, true))}</pre></div></div>`, buttonLink(taskPath(task), 'View enhancement task'));
}

function missingView() {
  return crumbs([['Record unavailable']]) +
    heading('Record unavailable', 'Check the address or return to the enhancement list.', { tools: buttonLink(roots.tasks, 'Enhancements') });
}

function viewForPath(path) {
  if (path === roots.tasks) return taskList();
  if (path === roots.measurements) return measurementList();
  if (path === `${roots.measurements}/Run`) return manualMeasurement();
  if (path === requestsPath) return signoffList();
  if (path.startsWith(`${roots.measurements}/Measure Record `)) {
    const measurement = state.measurements.find(item => measurementPath(item) === path);
    if (measurement) return measurementView(measurement);
  }
  if (path.startsWith(requestDetailPrefix) || path.startsWith(`${requestsPath}/`)) {
    const request = state.requests.find(item => requestPath(item) === path || `${requestsPath}/${requestId(item)}` === path);
    if (request) return requestView(request);
  }
  if (path.startsWith(`${roots.tasks}/Task `)) {
    const task = state.tasks.find(item => path === taskPath(item) || path.startsWith(`${taskPath(item)}/`));
    if (task) {
      if (path === taskPath(task)) return taskView(task);
      const report = task.reports.find(item => reportPath(task, item) === path);
      if (report) return regressionView(task, report);
    }
  }
  return missingView();
}



function render({ focus = false } = {}) {
  activeRoute = readRoute();
  renderNavigation();
  identitySelect.value = actor().id;
  document.getElementById('avatar').textContent = actor().initials;
  main.innerHTML = viewForPath(activeRoute.path);
  document.title = `${main.querySelector('h1').textContent} · Guardrail Studio`;
  if (focus) {
    main.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function showDialog(title, content, { drawer = false } = {}) {
  dialog.classList.toggle('drawer', drawer);
  dialog.innerHTML = `<header class="dialog-head"><h2 id="dialog-title">${escape(title)}</h2>
    <button class="close-button" type="button" data-action="close" aria-label="Close">×</button></header>${content}`;
  dialog.showModal();
}

function traceRequest(request) {
  if (!request) return;
  const task = taskFor(request);
  const measurement = measurementFor(task);
  showDialog('Review trace', `<div class="dialog-body">
    <section class="panel"><header class="panel-head"><h3>Measurement</h3></header>${facts([
      ['Record', `<a href="${routeLink(measurementPath(measurement))}">${measurementId(measurement)} ↗</a>`],
      ['Status', badge(measurementStatus(measurement))], ['Type', escape(measurement.source)],
    ])}</section><section class="panel"><header class="panel-head"><h3>Enhancement task</h3></header>${facts([
      ['Task', `<a href="${routeLink(taskPath(task))}">${taskId(task)} ↗</a>`], ['Status', badge(task.status)],
      ['Regression rounds', task.reports.length],
    ])}</section></div>`, { drawer: true });
}

function editTaskDialog(task, discard) {
  if (discard ? !mayDiscard(task) : !mayRequestSignoff(task)) return;
  const needsComment = discard && task.status === 'Review Ready';
  const title = discard ? 'Discard enhancement' : 'Request SignOff';
  const approvers = identities.filter(person => person.role === 'CU Approver');
  const approverField = `<label>Approver <span class="required">*</span><select name="approver" required>
    <option value="">Select an approver</option>${approvers.map(person =>
      `<option value="${person.id}">${escape(person.name)}</option>`).join('')}</select></label>`;
  showDialog(title, `<form data-form="${discard ? 'discard' : 'signoff'}" data-id="${task.id}">
    <div class="dialog-body"><p>${taskId(task)} · ${escape(policyById(task.policyId).name)}</p>
    ${discard ? '<p>Confirm discard to stop any unfinished work. The record stays in the task list.</p>' : approverField}
    ${!discard || needsComment ? `<label>Comment ${needsComment ? '<span class="required">*</span>' : '<small>Optional</small>'}
      <textarea name="comment" rows="4" maxlength="500" ${needsComment ? 'required' : ''} placeholder="${needsComment ? 'Enter the reason for discarding this task' : 'Add context for the approver'}"></textarea></label>` : ''}</div>
    <footer class="dialog-actions">${action('Cancel', 'close', null, 'secondary')}
      <button class="button ${discard ? 'danger' : 'primary'}" type="submit">${discard ? 'Discard task' : 'Submit request'}</button></footer></form>`);
}

function newMeasurement() {
  const measurement = { id: Math.max(...state.measurements.map(item => item.id)) + 1,
    at: new Date().toISOString(), source: 'Manual', status: measurementStates.progress[0], triggered: true, policyId: 'POL-104' };
  state.measurements.push(measurement);
  saveState();
  navigate(measurementPath(measurement));
  flash(`${measurementId(measurement)} started.`);
  advanceRuns();
}

function advanceRuns() {
  clearTimeout(progressTimer);
  const now = Date.now();
  const stepAt = at => Math.floor(Math.max(0, now - Date.parse(at)) / STEP_MS);
  let changed = false;
  let pending = false;
  for (const measurement of state.measurements.filter(measurementInProgress)) {
    const step = measurementStates.progress[stepAt(measurement.at)];
    const status = step ?? (measurement.triggered ? measurementStates.triggered : measurementStates.passed);
    if (measurement.status !== status) {
      measurement.status = status;
      changed = true;
      if (!step) {
        measurement.completedAt = new Date(Date.parse(measurement.at) + STEP_MS * measurementStates.progress.length).toISOString();
        if (measurement.triggered && !measurement.taskId) {
          const id = Math.max(...state.tasks.map(task => task.id)) + 1;
          measurement.taskId = id;
          state.tasks.push({ id, measurementId: measurement.id, policyId: measurement.policyId,
            status: taskProgress[0], at: measurement.completedAt, reports: [] });
        }
      }
    }
    pending ||= Boolean(step);
  }
  for (const task of state.tasks.filter(item => taskProgress.includes(item.status) && measurementFor(item)?.source === 'Manual')) {
    const step = taskProgress[stepAt(task.at)];
    const status = step ?? 'Review Ready';
    if (task.status !== status) {
      task.status = status;
      changed = true;
      if (!step) {
        task.reports.push({ id: `REG-${task.id}-1`, round: 1,
          at: new Date(Date.parse(task.at) + STEP_MS * taskProgress.length).toISOString(), fixedCount: 6 });
      }
    }
    pending ||= Boolean(step);
  }
  if (changed) {
    saveState();
    render();
  }
  if (pending) progressTimer = setTimeout(advanceRuns, 150);
}

function approveRequest(id) {
  const request = state.requests.find(item => item.id === id);
  const task = request && taskFor(request);
  if (!task || task.status !== 'Signoff Requested' || request.status !== 'Pending approval' ||
      actor().role !== 'CU Approver' || actor().id !== request.approver) return;
  request.status = 'Approved';
  request.approvedAt = new Date().toISOString();
  task.status = 'Approved';
  saveState();
  render();
  flash(`${requestId(request)} approved. Candidate is CR ready.`);
}

function exportRequest(id) {
  const request = state.requests.find(item => item.id === id && item.status === 'Approved');
  if (!request) return;
  const task = taskFor(request);
  const policy = policyById(task.policyId);
  const report = task.reports.at(-1);
  const payload = {
    releaseState: 'CR ready', signOffRequest: requestId(request), approvedBy: who(request.approver).name,
    approvedAt: request.approvedAt, enhancementTask: taskId(task), policyId: policy.id,
    policyName: policy.name, guardrailName: policy.guardrail, currentRegex: regex(policy, false),
    candidateRegex: regex(policy, true), regressionReport: report.id, candidateMetrics: reportScores(task, report).next,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${taskId(task)}-cr-artifact.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function submitTaskForm(form, data) {
  const task = state.tasks.find(item => item.id === Number(form.dataset.id));
  const comment = (data.get('comment') ?? '').trim();
  if (form.dataset.form === 'discard') {
    if (!mayDiscard(task)) return;
    if (task.status === 'Review Ready' && !form.elements.comment) {
      dialog.close();
      editTaskDialog(task, true);
      return;
    }
    if (form.elements.comment && !comment) {
      form.elements.comment.setCustomValidity('Enter a reason for discarding this task.');
      form.elements.comment.reportValidity();
      return;
    }
    task.status = 'Discarded';
    if (comment) task.discardReason = comment;
    const request = state.requests.find(item => item.id === task.requestId);
    if (request) request.status = 'Discarded';
    saveState();
    dialog.close();
    render();
    flash(`${taskId(task)} discarded. The record remains in the list.`);
    return;
  }
  if (!mayRequestSignoff(task)) return;
  const approver = who(data.get('approver'));
  if (approver?.role !== 'CU Approver') return;
  const id = Math.max(317, ...state.requests.map(item => item.id)) + 1;
  const request = { id, taskId: task.id, status: 'Pending approval', approver: approver.id, requester: actor().id,
    comment, at: new Date().toISOString() };
  state.requests.push(request);
  task.requestId = id;
  task.status = 'Signoff Requested';
  saveState();
  dialog.close();
  navigate(requestPath(request));
  flash(`${requestId(request)} assigned to ${approver.name}.`);
}

identitySelect.innerHTML = identities.map(person =>
  `<option value="${person.id}">${escape(person.name)} · ${escape(person.role)}</option>`).join('');
identitySelect.addEventListener('change', () => {
  state.identity = identitySelect.value;
  saveState();
  render();
});
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  main.focus();
});
window.addEventListener('hashchange', () => {
  if (dialog.open) dialog.close();
  render({ focus: true });
});

document.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action: command, id, request } = button.dataset;
  if (command === 'request-content') {
    showDialog('Request content', `<div class="dialog-body"><code>${escape(id)}</code><pre class="request-body">${escape(request)}</pre></div>`, { drawer: true });
  } else if (command === 'trace-request') {
    traceRequest(state.requests.find(item => item.id === Number(id)));
  } else if (command === 'close') {
    dialog.close();
  } else if (command === 'approve') {
    approveRequest(Number(id));
  } else if (command === 'export') {
    exportRequest(Number(id));
  } else if (command === 'signoff-form' || command === 'discard-form') {
    editTaskDialog(state.tasks.find(task => task.id === Number(id)), command === 'discard-form');
  }
});

function applyFilters(form) {
  const data = new FormData(form);
  navigate(activeRoute.path, { q: data.get('q').trim(), ready: data.get('ready'), mine: data.get('mine') });
}

document.addEventListener('submit', event => {
  const form = event.target;
  if (!form.matches('form[data-form]')) return;
  event.preventDefault();
  if (form.dataset.form === 'filter') applyFilters(form);
  else if (form.dataset.form === 'run') newMeasurement();
  else submitTaskForm(form, new FormData(form));
});
document.addEventListener('change', event => {
  const input = event.target;
  if (input.matches('form[data-form="filter"] input[type="checkbox"]')) applyFilters(input.form);
});
dialog.addEventListener('input', event => {
  if (event.target.matches('textarea')) event.target.setCustomValidity('');
});
render();
advanceRuns();


