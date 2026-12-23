"use strict";

import {canCompare, comparePeriods} from "./period.mjs";

const get = (id) => document.getElementById(id);
const questionInput = get("question");
const mode = get("mode");
const sampleQuestion = "What is total revenue by region?";
const sampleExamples = [
  [sampleQuestion, "Revenue by region"],
  ["Which region performed best?", "Compare regions"],
  ["Show the top 5 products by revenue", "Top 5 products"],
  ["What is monthly revenue?", "Monthly revenue"],
];
const steps = [
  ["schema", "Resolve schema", "Inspect the active dataset."],
  ["plan", "Plan and draft", "Turn the question into a candidate SELECT."],
  ["validate", "Validate SQL", "Check SQL and schema access before execution."],
  ["execute", "Execute read-only", "Run the approved query with resource limits."],
  ["explain", "Explain results", "Summarize the returned rows."],
];
const labels = {
  ready: "Ready", running: "Running", repairable: "Repairing", completed: "Completed",
  rejected: "Rejected", unsupported: "Unsupported", clarification: "Needs clarification", failed: "Failed",
};
const terminal = new Set(["completed", "rejected", "unsupported", "clarification", "failed"]);
const formatter = new Intl.NumberFormat(undefined, {maximumFractionDigits: 5});
let dataset = null;
let history = [];
let selectedHistory = null;
let activeEvents = [];
let busy = false;
let preferredView = "table";
let openedQuestion = null;
let savedQuestions = [];
let resultFilter = null;
let renderedResult = null;
const projectsKey = "querypilot.projects.v1";
let projects = [{id: "default", name: "My workspace"}];
let currentProject = projects[0];
try {
  const stored = JSON.parse(localStorage.getItem(projectsKey));
  if (Array.isArray(stored) && stored.length) projects = stored;
  currentProject = projects.find(item => item.id === sessionStorage.getItem("querypilot.active")) || projects[0];
  document.documentElement.dataset.appearance = localStorage.getItem("querypilot.theme") || "light";
} catch {
  notify("Browser storage is unavailable.", true);
}
function projectKey(key) {
  return currentProject.id === "default" ? key : key + "." + currentProject.id;
}
const savedKey = projectKey("querypilot.saved-questions.v1");
const presetKey = "querypilot.csv-presets.v1";
let presets = [];
let pendingMapping = null;
let checkedJoin = null;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, handler, className) {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", handler);
  return node;
}

function notify(message = "", error = false) {
  const target = get("notification");
  target.hidden = !message;
  target.textContent = message;
  target.dataset.error = error;
}

async function json(response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The request failed.");
  return data;
}

function post(path, body) {
  return fetch(path, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body),
  });
}

function setBusy(value) {
  busy = value;
  for (const id of ["load-sample", "file-picker", "remove-dataset", "mode", "repair-demo", "csv-preset", "save-preset"]) {
    get(id).disabled = busy;
  }
  get("launch-investigation").disabled = busy || !dataset;
  get("run-query").disabled = busy || !dataset;
  get("define-metric").disabled = busy || !dataset;
  get("open-join").disabled = busy || (dataset?.tables.length || 0) < 2;
  get("open-join").title = (dataset?.tables.length || 0) < 2 ? "Upload at least two tables to build a join." : "";
  get("open-dashboard").disabled = busy;
  const analyticsForm = get("analytics-form");
  if (analyticsForm) analyticsForm.querySelector("button").disabled = busy || !dataset;
  get("pin-saved").disabled = busy;
  get("run-query").textContent = busy ? "Working…" : openedQuestion ? "Run saved query →" : "Ask QueryPilot →";
}

function dataTable(result) {
  const table = element("table");
  const head = table.createTHead().insertRow();
  for (const column of result.columns) {
    const cell = element("th", column);
    cell.scope = "col";
    head.append(cell);
  }
  const body = table.createTBody();
  for (const row of result.rows) {
    const tr = body.insertRow();
    for (const value of row) {
      const number = typeof value === "number";
      const cell = element("td", number ? formatter.format(value) : value ?? "NULL",
        value === null ? "null" : number ? "number" : "");
      tr.append(cell);
    }
  }
  if (result.rows.length === 0) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = result.columns.length;
    cell.textContent = "No matching rows";
  }
  return table;
}

async function inspectTable(name, kind) {
  if (busy) return;
  const title = name + (kind === "health" ? " · dataset health" : " · preview");
  get("preview-title").textContent = title;
  get("preview-body").textContent = "Inspecting table…";
  get("preview-dialog").showModal();
  try {
    const params = new URLSearchParams({table: name, dataset: dataset.id});
    const result = await json(await fetch(`/api/${kind}?` + params));
    if (get("preview-title").textContent !== title) return;
    const wrap = element("div", undefined, "table-wrap");
    if (kind === "health") {
      wrap.append(dataTable({
        columns: ["Column", "Type", "Missing values", "Missing %", "Repeated non-NULL values"],
        rows: result.columns.map((column) => [
          column.name, column.type, column.missing,
          result.row_count ? formatter.format(column.missing * 100 / result.row_count) + "%" : "—", column.repeated,
        ]),
      }));
      const summary = element("p", `${formatter.format(result.row_count)} rows · ${result.columns.length} columns. Blank text and NULL count as missing. Repeated values are useful for checking candidate keys.`, "health-summary");
      get("preview-body").replaceChildren(summary, wrap);
    } else {
      wrap.append(dataTable(result));
      get("preview-body").replaceChildren(wrap);
    }
  } catch (error) {
    if (get("preview-title").textContent === title) get("preview-body").textContent = error.message;
  }
}

function setExamples() {
  let examples = [];
  if (dataset?.sample) {
    examples = sampleExamples;
  } else if (dataset) {
    const table = dataset.tables[0];
    examples = [[`Count rows in ${table.name}`, "Count rows"],
      [`Show first 5 rows in ${table.name}`, "Preview 5 rows"]];
    const numeric = table.columns.find((col) => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(col.type));
    if (numeric) examples.push([`Average ${numeric.name} in ${table.name}`, `Average ${numeric.name}`]);
    const category = table.columns.find((col) => /CHAR|CLOB|TEXT/i.test(col.type));
    if (category) examples.push([`Count rows by ${category.name} in ${table.name}`, `Count by ${category.name}`]);
  }
  get("examples").replaceChildren(...examples.map(([question, label]) =>
    button(label, () => ask(question))));
}

function setDataset(data) {
  dataset = data.dataset;
  mode.querySelector('option[value="model"]').disabled = !data.model;
  if (!data.model && mode.value === "model") mode.value = "offline";
  get("engine").textContent = data.engine;
  get("dataset-name").textContent = dataset?.name || "No dataset";
  get("dataset-name").title = dataset?.name || "";
  get("dataset-kind").textContent = dataset?.sample ? "Synthetic retail dataset" : dataset ? "Uploaded dataset" : "";
  get("table-count").textContent = dataset ? dataset.tables.length + " table" + (dataset.tables.length === 1 ? "" : "s") : "";
  get("hero-dataset-name").textContent = dataset?.name || "No dataset loaded";
  get("hero-dataset-detail").textContent = dataset ? get("table-count").textContent + " · Read-only" : "Open Data to upload a file";
  get("remove-dataset").hidden = !dataset;
  get("save-preset").hidden = !dataset?.single_csv;
  get("repair-demo").hidden = !dataset?.sample;
  get("question").placeholder = dataset?.sample ? sampleQuestion : "Count rows in a table";
  const schema = get("schema");
  schema.replaceChildren();
  for (const [index, table] of (dataset?.tables || []).entries()) {
    const details = element("details");
    details.open = index === 0;
    const title = table.count === null ? table.name : `${table.name} · ${formatter.format(table.count)} rows`;
    const list = element("ul", undefined, "schema-columns");
    for (const column of table.columns) {
      const li = element("li");
      const label = element("span", column.name);
      if (column.original !== column.name) label.title = "CSV header: " + column.original;
      li.append(label, element("small", column.type));
      list.append(li);
    }
    details.append(element("summary", title), list,
      button("Preview rows", () => inspectTable(table.name, "preview"), "plain-side"),
      button("Health check", () => inspectTable(table.name, "health"), "plain-side"));
    schema.append(details);
  }
  if (!dataset) schema.append(element("p", "Load a dataset to inspect its tables.", "side-empty"));
  setExamples();
  history = [];
  activeEvents = [];
  selectedHistory = null;
  renderHistory();
  renderSavedQuestions();
  render([]);
  if (openedQuestion) showSavedSql();
  if (get("analytics-form")) mountAnalytics();
}

function setView(chart) {
  get("show-table").setAttribute("aria-pressed", String(!chart));
  get("show-chart").setAttribute("aria-pressed", String(chart));
  get("result-table").hidden = chart;
  get("chart").hidden = !chart;
}

function downloadResults() {
  const result = visibleResult(activeEvents.at(-1)?.result);
  if (!result?.rows.length) return;
  const field = (value) => {
    if (value === null) return "";
    if (typeof value === "number") return String(value);
    // Keep text cells inert when a spreadsheet opens the exported CSV.
    const safe = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const csv = [result.columns, ...result.rows].map((row) => row.map(field).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv, "\r\n"], {type: "text/csv;charset=utf-8"}));
  const link = element("a");
  link.href = url;
  link.download = "querypilot-results.csv";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function drawChart(result, chart) {
  chart.replaceChildren();
  const compatible = result.columns.length === 2 && result.rows.length > 0
    && result.rows.length <= 16 && result.rows.every(([label, value]) =>
      typeof label === "string" && typeof value === "number" && value >= 0);
  if (!compatible) return false;
  const max = Math.max(1, ...result.rows.map((row) => row[1]));
  for (const [label, value] of result.rows) {
    const line = element("div", undefined, "bar-row");
    const bar = element("meter");
    bar.max = max;
    bar.value = value;
    bar.setAttribute("aria-label", label + " " + result.columns[1]);
    line.append(element("span", label), bar, element("span", formatter.format(value), "number"));
    chart.append(line);
  }
  return true;
}

function visibleResult(result) {
  if (!result || !resultFilter) return result;
  const {index, value} = resultFilter;
  return {...result, rows: result.rows.filter((row) =>
    row[index] !== null && String(row[index]).trim().toLowerCase() === value.toLowerCase())};
}

function renderResult(result) {
  if (renderedResult !== result) {
    renderedResult = result;
    resultFilter = null;
    get("filter-form").reset();
    get("filter-column").replaceChildren(...(result?.columns || []).map((column, index) =>
      new Option(column, String(index))));
    const refs = activeEvents.at(-1)?.references || [];
    const tables = [...new Set(refs.map(([table]) => table))];
    const source = tables.length === 1 && dataset?.tables.find((table) => table.name === tables[0]);
    get("followup-panel").hidden = !source || !result;
    get("followup-panel").open = false;
    get("followup-form").reset();
    get("followup-column").replaceChildren(...(source?.columns || []).map((column) =>
      new Option(column.name, column.name)));
  }
  get("evidence").hidden = !result;
  if (!result) {
    get("result-table").replaceChildren();
    get("chart").replaceChildren();
    return;
  }
  const visible = visibleResult(result);
  const count = visible.rows.length;
  get("clear-filter").hidden = !resultFilter;
  get("row-meta").textContent = resultFilter
    ? `${count} of ${result.rows.length} rows · ${result.columns[resultFilter.index]} = ${resultFilter.value}${result.truncated ? " · preview limit" : ""}`
    : `${formatter.format(count)} ${count === 1 ? "row" : "rows"}${result.truncated ? " · preview limit" : ""}`;
  get("download-results").disabled = !count;
  get("result-table").replaceChildren(dataTable(visible));
  const compatible = drawChart(visible, get("chart"));
  get("show-chart").disabled = !compatible;
  get("show-chart").title = compatible ? "" : "Chart needs up to 16 labels with nonnegative numeric values.";
  setView(preferredView === "chart" && compatible);
}

function render(events, waiting = false) {
  const final = events.at(-1);
  const status = final?.status || (waiting ? "running" : "ready");
  const finished = terminal.has(status);
  const result = final?.result;
  const timeline = get("timeline");
  timeline.replaceChildren();
  const timelineData = events.length ? events.map((event) => [
    steps.find(([name]) => name === event.stage)?.[1] || (event.stage === "repair" ? "Repair SQL" : "Workflow error"),
    event.detail,
    ["failed", "rejected", "repairable", "unsupported", "clarification"].includes(event.status) ? "attention" : "done",
    event.status === "repairable" ? event.sql : "",
  ]) : steps.map(([, title, detail]) => [title, detail, "pending"]);
  for (const [title, detail, state, failedSql] of timelineData) {
    const item = element("li");
    const dot = element("span", state === "attention" ? "!" : state === "done" ? "✓" : "·", "step-dot " + state);
    dot.setAttribute("aria-hidden", "true");
    item.append(dot, element("strong", title), element("p", detail));
    if (failedSql) {
      const draft = element("details", undefined, "failed-draft");
      const code = element("pre", failedSql);
      code.tabIndex = 0;
      draft.append(element("summary", "View failed SQL"), code);
      item.append(draft);
    }
    timeline.append(item);
  }
  get("results").setAttribute("aria-busy", String(waiting && !finished));
  get("result-status").dataset.status = status;
  get("result-status").textContent = labels[status];
  const sources = new Set(final?.status === "completed" ? final.references?.map(([table]) => table) : []);
  get("query-sources").replaceChildren(...[...sources].map(table =>
    button("Preview source · " + table, () => inspectTable(table, "preview"), "download-button")));
  get("answer").textContent = finished ? final.detail : waiting ? "The workflow is running…" :
    "Run a question to see the answer and its supporting rows.";
  get("elapsed").textContent = typeof final?.elapsed_ms === "number" ? `${formatter.format(final.elapsed_ms)} ms` : "";
  get("request-id").textContent = final?.request_id ? `Run ${final.request_id}` : "";
  get("clarification").hidden = status !== "clarification" || !final.options?.length;
  get("clarification").replaceChildren(...(status === "clarification" ? final.options || [] : [])
    .map((option) => button(option, () => ask(option))));
  renderResult(result);
  renderPeriodActions();
  get("sql").textContent = final?.sql || "-- SQL will appear here";
  get("copy-sql").disabled = !final?.sql;
  get("validation").textContent = `Validation ${final?.validation || "pending"}`;
  const queryTime = typeof final?.query_ms === "number" ? ` · ${formatter.format(final.query_ms)} ms` : "";
  get("execution").textContent = `Execution ${final?.execution || "pending"}${queryTime}`;
}

function renderHistory() {
  const container = get("history");
  container.replaceChildren();
  if (!history.length) {
    container.append(element("p", "Questions from this tab appear here.", "side-empty"));
    return;
  }
  for (const entry of history) {
    const item = button(entry.question, () => {
      if (busy) return;
      selectSaved(null);
      location.hash = "querypilot";
      showService();
      selectedHistory = entry;
      activeEvents = entry.events;
      questionInput.value = entry.question;
      mode.value = entry.mode;
      render(activeEvents);
      renderHistory();
    });
    item.setAttribute("aria-current", String(entry === selectedHistory));
    item.append(element("small", `${labels[entry.events.at(-1).status]} · ${entry.time}`));
    container.append(item);
  }
}

function showSavedSql() {
  get("sql").textContent = openedQuestion.sql;
  get("copy-sql").disabled = false;
  get("answer").textContent = dataset
    ? `Run this saved query against ${dataset.name}.`
    : "Upload a dataset to run this saved query.";
}

function selectSaved(entry) {
  const wasOpen = Boolean(openedQuestion);
  openedQuestion = entry;
  get("saved-selection").hidden = !entry;
  get("saved-title").textContent = entry?.name || "";
  get("saved-definition").hidden = !entry?.verified;
  get("saved-definition").textContent = entry?.verified
    ? `Reviewed SQL${entry.definition ? " · " + entry.definition : ""}` : "";
  get("pin-saved").textContent = entry?.pinned ? "Unpin" : "Pin to dashboard";
  questionInput.readOnly = Boolean(entry);
  get("examples").hidden = Boolean(entry);
  if (entry) {
    questionInput.value = entry.question;
    activeEvents = [];
    selectedHistory = null;
    renderHistory();
    render([]);
    showSavedSql();

    (dataset ? get("run-query") : get("toggle-dataset")).focus();
  } else if (wasOpen && !activeEvents.length) {
    render([]);
  }
  setBusy(busy);
  renderSavedQuestions();
}

function renderSavedQuestions() {
  const list = get("saved-questions");
  list.replaceChildren();
  if (!savedQuestions.length) {
    list.append(element("p", "Save a result to run its query again.", "side-empty"));
    return;
  }
  const search = get("search-saved").value.trim().toLowerCase();
  const matches = savedQuestions.filter((entry) =>
    [entry.name, entry.question, entry.definition, ...(entry.tags || [])].some((text) => text?.toLowerCase().includes(search)));
  if (!matches.length) list.append(element("p", "No saved questions match.", "side-empty"));
  for (const entry of matches) {
    const item = button(entry.name, () => { if (!busy) { location.hash = "querypilot"; showService(); selectSaved(entry); } });
    item.setAttribute("aria-current", String(entry === openedQuestion));
    if (entry.verified) item.append(element("small", "Reviewed SQL"));
    const compatible = dataset && entry.references.every(([table, column, type]) =>
      dataset.tables.some(candidate => candidate.name === table && (!column ||
        candidate.columns.some(field => field.name === column && field.type === type))));
    item.append(element("small", [entry.source, entry.lastRun && new Date(entry.lastRun).toLocaleDateString(),
      compatible ? "Schema matches" : "Reconnect or check schema", ...(entry.tags || [])].filter(Boolean).join(" · ")));
    const tags = button("Edit tags", () => {
      if (busy) return;
      const value = prompt("Comma-separated tags", (entry.tags || []).join(", "));
      if (value === null) return;
      try {
        const updated = {...entry, tags:value.split(",").map(tag => tag.trim().slice(0, 40)).filter(Boolean).slice(0, 8)};
        persistQuestions(savedQuestions.map(item => item === entry ? updated : item));
        if (openedQuestion === entry) openedQuestion = updated;
      } catch (error) { notify(error.message, true); }
    }, "plain-side");
    list.append(item, tags);
  }
}

async function fetchRun(payload, onUpdate = () => {}) {
  const response = await post("/api/query", {...payload, dataset: dataset.id});
  if (!response.ok) await json(response);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const events = [];
  let buffer = "";
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (line) events.push(JSON.parse(line));
    }
    onUpdate(events);
  }
  if (!terminal.has(events.at(-1)?.status)) throw new Error("The connection closed before the run finished.");
  return events;
}

function savedPayload(entry) {
  return {question: entry.question, mode: "offline", saved: {sql: entry.sql, references: entry.references},
    ...(entry.join ? {join: entry.join} : {})};
}

async function ask(question, seeded = false, saved = null, metric = null, followup = null, join = null) {
  if (busy || !dataset || !question.trim()) return;
  if ((!saved || followup) && openedQuestion) selectSaved(null);
  questionInput.value = question;
  setBusy(true);
  activeEvents = [];
  selectedHistory = null;
  renderHistory();
  render(activeEvents, true);
  try {
    const selectedMode = saved || metric || join ? "offline" : mode.value;
    const payload = saved ? savedPayload(saved) : {question, mode: selectedMode, repair_demo: seeded, metric};
    if (followup) payload.followup = followup;
    if (join) payload.join = join;
    activeEvents = await fetchRun(payload, (events) => {
      activeEvents = events;
      render(events, true);
    });
    if (saved && !followup && activeEvents.at(-1)?.status === "completed") {
      const updated = {...saved, lastRun:new Date().toISOString(), source:dataset.name};
      try {
        persistQuestions(savedQuestions.map(item => item === saved ? updated : item));
        if (openedQuestion === saved) openedQuestion = updated;
      } catch { notify("The query ran, but the Library could not save its run date.", true); }
    }
    const entry = {question, events: activeEvents, mode: selectedMode,
      time: new Date().toLocaleTimeString([], {hour: "numeric", minute: "2-digit"})};
    history = [entry, ...history].slice(0, 8);
    selectedHistory = entry;
    renderHistory();
  } catch (error) {
    activeEvents.push({...activeEvents.at(-1), status: "failed", stage: "workflow", detail: error.message});
  } finally {
    render(activeEvents);
    setBusy(false);
  }
}

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 16384) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return btoa(binary);
}

async function switchDataset(path, payload, onError = (error) => notify(error.message, true)) {
  setBusy(true);
  notify(path === "/api/dataset" ? "Importing dataset…" : "");
  try {
    const body = typeof payload === "function" ? await payload() : payload;
    if (path === "/api/dataset" && dataset && !await approveImport(body)) return false;
    const result = await json(await post(path, path === "/api/dataset" && dataset ? {...body, expected_dataset:dataset.id} : body));
    setDataset(result);
    rememberDataset(result.dataset);
    if (!openedQuestion) questionInput.value = "";
    notify(result.dataset?.warnings.join(" ") || "");
    return true;
  } catch (error) {
    notify();
    onError(error);
    return false;
  } finally {
    setBusy(false);
  }
}

function persistQuestions(entries) {
  localStorage.setItem(savedKey, JSON.stringify(entries));
  savedQuestions = entries;
  renderSavedQuestions();
}

function currentPeriodResult() {
  const final = activeEvents.at(-1);
  return openedQuestion && final?.status === "completed" && final.sql === openedQuestion.sql
    ? final.result : null;
}

function renderPeriodActions() {
  const result = currentPeriodResult();
  const baseline = openedQuestion?.baseline;
  get("period-actions").hidden = !result;
  get("save-baseline").disabled = !canCompare(result);
  get("compare-periods").disabled = !baseline || !canCompare(result);
  get("baseline-caption").textContent = !result ? "" : !canCompare(result)
    ? "Use a single numeric total or up to 100 unique groups with one numeric measure."
    : baseline ? `Baseline: ${baseline.label}` : "Save this period before uploading the next CSV.";
}

function renderPresets(selected = "") {
  get("csv-preset").replaceChildren(new Option("No preset", ""),
    ...presets.map((preset, index) => new Option(preset.name, String(index))));
  get("csv-preset").value = selected;
}

function storePresets(next, selected) {
  localStorage.setItem(presetKey, JSON.stringify(next));
  presets = next;
  renderPresets(selected);
}

async function mapPreset(file, preset) {
  setBusy(true);
  try {
    const files = [{name: file.name, data: base64(new Uint8Array(await file.arrayBuffer()))}];
    const {headers} = await json(await post("/api/csv-headers", {files}));
    const fields = get("mapping-fields");
    fields.replaceChildren();
    const inputs = preset.columns.map(({target, type, source}, index) => {
      const label = element("label", `${target} (${type})`);
      label.htmlFor = "mapping-column-" + index;
      const select = element("select");
      select.id = label.htmlFor;
      select.required = true;
      select.append(new Option("Choose incoming column", ""), ...headers.map((header) => new Option(header)));
      select.value = headers.includes(source) ? source : headers.includes(target) ? target : "";
      fields.append(label, select);
      return {target, type, select};
    });
    pendingMapping = {files, preset, inputs};
    get("mapping-caption").textContent = `${file.name} → ${preset.table}. Review the headers. A successful import remembers your confirmed mappings.`;
    get("mapping-error").hidden = true;
    get("mapping-dialog").showModal();
  } catch (error) {
    notify(error.message, true);
  } finally {
    setBusy(false);
  }
}

function refreshMetricFields(reset = false) {
  const columns = dataset.tables.find((table) => table.name === get("metric-table").value)?.columns || [];
  const numeric = columns.filter((col) => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(col.type));
  if (reset) {
    for (const id of ["metric-measure", "metric-subtract"]) {
      get(id).replaceChildren(...numeric.map((column) => new Option(column.name)));
    }
    get("metric-group").replaceChildren(new Option("None", ""),
      ...columns.map((column) => new Option(column.name)));
  }
  const operation = get("metric-operation").value;
  get("metric-measure-field").hidden = operation === "count";
  get("metric-subtract-field").hidden = operation !== "difference";
}

async function refreshDashboard() {
  if (busy) return;
  const cards = get("dashboard-cards");
  const status = get("dashboard-status");
  const pinned = savedQuestions.filter((entry) => entry.pinned);
  cards.replaceChildren();
  get("print-dashboard").disabled = true;
  get("refresh-dashboard").disabled = !dataset || !pinned.length;
  if (!pinned.length) {
    status.textContent = "Open a saved question and pin it to add a card.";
    return;
  }
  if (!dataset) {
    status.textContent = "Upload a dataset to refresh your pinned questions.";
    return;
  }
  const activeName = dataset.name;
  status.textContent = `Refreshing against ${activeName}…`;
  get("refresh-dashboard").disabled = true;
  setBusy(true);
  let completed = 0;
  try {
    for (const entry of pinned) {
      const card = element("section", undefined, "dashboard-card");
      card.append(element("h3", entry.name));
      if (entry.verified && entry.definition) card.append(element("p", entry.definition, "health-summary"));
      const body = element("div", "Running…");
      card.append(body);
      const sqlDetails = element("details", undefined, "dashboard-sql");
      sqlDetails.append(element("summary", "Query SQL"), element("pre", entry.sql));
      card.append(sqlDetails);
      cards.append(card);
      try {
        const events = await fetchRun(savedPayload(entry));
        const final = events.at(-1);
        if (final.status !== "completed") throw new Error(final.detail);
        const result = final.result;
        if (result.columns.length === 1 && result.rows.length === 1 && result.rows[0][0] !== null) {
          const value = result.rows[0][0];
          body.replaceChildren(element("strong", typeof value === "number" ? formatter.format(value) : value, "dashboard-value"));
        } else {
          const chart = element("div", undefined, "chart");
          const table = element("div", undefined, "table-wrap");
          table.append(dataTable(result));
          body.replaceChildren(drawChart(result, chart) ? chart : table);
          if (result.truncated) body.append(element("p", "Result preview limit reached.", "health-summary"));
        }
        completed++;
      } catch (error) {
        body.textContent = error.message;
      }
    }
    status.textContent = `${completed} of ${pinned.length} cards refreshed from ${activeName}.`;
    get("print-dashboard").disabled = false;
  } finally {
    setBusy(false);
    get("refresh-dashboard").disabled = false;
  }
}

get("define-metric").addEventListener("click", () => {
  if (busy || !dataset) return;
  get("metric-form").reset();
  get("metric-table").replaceChildren(...dataset.tables.map((table) => new Option(table.name)));
  refreshMetricFields(true);
  get("metric-dialog").showModal();
});
get("metric-table").addEventListener("change", () => refreshMetricFields(true));
get("metric-operation").addEventListener("change", () => refreshMetricFields());
get("cancel-metric").addEventListener("click", () => get("metric-dialog").close());
get("metric-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = get("metric-name").value.trim();
  if (!name) return;
  const metric = Object.fromEntries(["table", "operation", "measure", "subtract", "group"]
    .map((field) => [field, get("metric-" + field).value]));
  get("metric-dialog").close();
  ask(name, false, null, metric);
});
get("filter-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const value = get("filter-value").value.trim();
  const result = activeEvents.at(-1)?.result;
  if (!value || !result) return;
  const index = Number(get("filter-column").value);
  const directMatch = result.rows.some((row) => String(row[index]).trim().toLowerCase() === value.toLowerCase());
  resultFilter = {index, value: directMatch ? value : value.replace(/^only\s+(?:the\s+)?/i, "")};
  renderResult(result);
});
get("clear-filter").addEventListener("click", () => {
  resultFilter = null;
  get("filter-form").reset();
  renderResult(activeEvents.at(-1)?.result);
  get("filter-value").focus();
});
get("pin-saved").addEventListener("click", () => {
  if (busy || !openedQuestion) return;
  const pinned = !openedQuestion.pinned;
  if (pinned && savedQuestions.filter((entry) => entry.pinned).length >= 8) {
    notify("The dashboard holds up to eight pinned questions.", true);
    return;
  }
  const next = {...openedQuestion, pinned};
  try {
    persistQuestions(savedQuestions.map((entry) => entry === openedQuestion ? next : entry));
    openedQuestion = next;
    get("pin-saved").textContent = pinned ? "Unpin" : "Pin to dashboard";
    renderSavedQuestions();
  } catch {
    notify("Could not update the dashboard in this browser.", true);
  }
});
get("open-dashboard").addEventListener("click", () => {
  if (busy) return;
  get("dashboard-dialog").showModal();
  refreshDashboard();
});
get("refresh-dashboard").addEventListener("click", refreshDashboard);
const joinFields = {
  left: "join-left", right: "join-right", left_key: "join-left-key", right_key: "join-right-key",
  kind: "join-kind", group: "join-group", measure: "join-measure",
};

function joinDefinition() {
  return Object.fromEntries(Object.entries(joinFields).map(([key, id]) => [key, get(id).value]));
}

function resetJoinCheck() {
  checkedJoin = null;
  get("run-join").disabled = true;
  get("join-check-result").replaceChildren();
  get("join-check-result").dataset.warning = "false";
}

function populateJoinColumns() {
  const {left, right} = joinDefinition();
  const leftColumns = dataset.tables.find((table) => table.name === left).columns;
  const rightColumns = dataset.tables.find((table) => table.name === right).columns;
  for (const [id, columns] of [["join-left-key", leftColumns], ["join-right-key", rightColumns],
    ["join-group", rightColumns]]) {
    get(id).replaceChildren(...columns.map((column) => new Option(column.name)));
  }
  const common = leftColumns.find((column) => rightColumns.some((rightCol) => rightCol.name === column.name));
  if (common) get("join-left-key").value = get("join-right-key").value = common.name;
  const label = rightColumns.find((column) => /TEXT|CHAR|CLOB/i.test(column.type));
  if (label) get("join-group").value = label.name;
  get("join-measure").replaceChildren(new Option("Count rows", ""),
    ...leftColumns.filter((column) => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(column.type))
      .map((column) => new Option("Sum " + column.name, column.name)));
}

get("open-join").addEventListener("click", () => {
  if (busy || (dataset?.tables.length || 0) < 2) return;
  get("join-form").reset();
  for (const id of ["join-left", "join-right"]) {
    get(id).replaceChildren(...dataset.tables.map((table) => new Option(table.name)));
  }
  get("join-right").selectedIndex = 1;
  populateJoinColumns();
  resetJoinCheck();
  get("join-dialog").showModal();
});
get("close-join").addEventListener("click", () => get("join-dialog").close());
get("join-form").addEventListener("change", (event) => {
  if ([get("join-left"), get("join-right")].includes(event.target)) populateJoinColumns();
  resetJoinCheck();
});
get("join-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !dataset) return;
  const join = joinDefinition();
  resetJoinCheck();
  setBusy(true);
  get("check-join").disabled = true;
  const output = get("join-check-result");
  output.textContent = "Checking for unmatched rows and duplicate matches…";
  try {
    const stats = await json(await post("/api/join-check", {dataset: dataset.id, join}));
    if (!get("join-dialog").open || JSON.stringify(joinDefinition()) !== JSON.stringify(join)) return;
    const status = element("p", `${stats.total} source rows · ${stats.unmatched} unmatched`);
    output.replaceChildren(status);
    if (stats.duplicate) {
      output.dataset.warning = "true";
      output.append(element("strong", `Duplicate lookup matches affect ${stats.duplicate} source rows and would add ${stats.extra_rows} joined rows. Totals are blocked.`));
    } else {
      output.append(element("p", "No duplicate matches. The summary can run."));
      checkedJoin = join;
      get("run-join").disabled = false;
    }
    if (stats.examples) {
      const table = element("div", undefined, "table-wrap");
      table.append(dataTable(stats.examples));
      output.append(element("strong", "Unmatched keys (up to 10)"), table);
    }
  } catch (error) {
    output.dataset.warning = "true";
    output.textContent = error.message;
  } finally {
    get("check-join").disabled = false;
    setBusy(false);
  }
});
get("run-join").addEventListener("click", () => {
  if (busy || !checkedJoin) return;
  const join = checkedJoin;
  const metric = join.measure ? `Total ${join.measure}` : "Count rows";
  get("join-dialog").close();
  ask(`${metric} in ${join.left} by ${join.right}.${join.group}`.slice(0, 600), false, null, null, null, join);
});
get("print-dashboard").addEventListener("click", () => {
  if (busy) return;
  const cards = get("dashboard-cards").cloneNode(true);
  cards.removeAttribute("id");
  for (const details of cards.querySelectorAll("details")) details.open = true;
  get("print-report").replaceChildren(
    element("h1", "QueryPilot dashboard"),
    element("p", get("dashboard-status").textContent),
    element("p", new Date().toLocaleString()),
    cards,
  );
  document.body.classList.add("printing-dashboard");
  try {
    window.print();
  } finally {
    document.body.classList.remove("printing-dashboard");
  }
});
get("followup-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const original = activeEvents.at(-1);
  const text = get("followup-value").value.trim();
  if (!text || original?.status !== "completed") return;
  const value = text.replace(/^only\s+(?:the\s+)?/i, "");
  if (!value) return;
  const column = get("followup-column").value;
  const question = `${original.question} · ${column} = ${value}`.slice(0, 600);
  ask(question, false, {...original, question}, null, {column, value});
});
get("question-form").addEventListener("submit", (event) => {
  event.preventDefault();
  ask(questionInput.value.trim(), false, openedQuestion);
});
get("close-saved").addEventListener("click", () => {
  if (busy) return;
  selectSaved(null);
  questionInput.value = "";
  questionInput.focus();
});
get("save-question").addEventListener("click", () => {
  if (busy || activeEvents.at(-1)?.status !== "completed") return;
  get("save-name").value = activeEvents.at(-1).question.slice(0, 100);
  get("save-verified").checked = false;
  get("save-definition").value = "";
  get("definition-label").hidden = true;
  get("save-definition").hidden = true;
  get("save-dialog").showModal();
  get("save-name").select();
});
get("save-verified").addEventListener("change", () => {
  const checked = get("save-verified").checked;
  get("definition-label").hidden = !checked;
  get("save-definition").hidden = !checked;
});
get("cancel-save").addEventListener("click", () => get("save-dialog").close());
get("save-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = get("save-name").value.trim();
  const final = activeEvents.at(-1);
  if (!name || final?.status !== "completed") return;
  const verified = get("save-verified").checked;
  const entry = {name, source:dataset.name, lastRun:new Date().toISOString(), question: final.question, sql: final.sql, references: final.references,
    ...(final.join ? {join: final.join} : {}),
    verified, definition: verified ? get("save-definition").value.trim() : ""};
  get("save-dialog").close();
  try {
    if (savedQuestions.length >= 100) throw new Error("This browser already holds 100 saved questions.");
    persistQuestions([entry, ...savedQuestions]);
    notify(`Saved "${name}" in this browser.`);
  } catch (error) {
    notify(`Could not save the question on this browser. ${error.message}`, true);
  }
});
questionInput.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    get("question-form").requestSubmit();
  }
});
get("save-preset").addEventListener("click", () => {
  if (busy || !dataset?.single_csv) return;
  get("preset-name").value = dataset.tables[0].name;
  get("preset-dialog").showModal();
  get("preset-name").select();
});
get("cancel-preset").addEventListener("click", () => get("preset-dialog").close());
get("preset-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = get("preset-name").value.trim();
  if (!name || !dataset?.single_csv) return;
  const table = dataset.tables[0];
  const preset = {name, table: table.name, columns: table.columns.map((col) =>
    ({source: col.original, target: col.name, type: col.type}))};
  get("preset-dialog").close();
  try {
    const next = [...presets.filter((item) => item.name !== name), preset];
    storePresets(next, String(next.length - 1));
    notify(`Saved CSV preset "${name}".`);
  } catch {
    notify("This browser could not store the CSV preset.", true);
  }
});
get("cancel-mapping").addEventListener("click", () => get("mapping-dialog").close());
get("mapping-dialog").addEventListener("close", () => { pendingMapping = null; });
get("mapping-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !pendingMapping) return;
  const {files, preset, inputs} = pendingMapping;
  const mapping = inputs.map(({target, type, select}) => ({target, type, source: select.value}));
  const errorBox = get("mapping-error");
  const showError = (message) => {
    errorBox.textContent = message;
    errorBox.hidden = false;
  };
  if (new Set(mapping.map((item) => item.source)).size !== mapping.length) {
    showError("Map each saved column to a different incoming header.");
    return;
  }
  errorBox.hidden = true;
  get("confirm-mapping").disabled = true;
  try {
    if (await switchDataset("/api/dataset", {files, table_name: preset.table, mapping},
      (error) => showError(error.message))) {
      get("mapping-dialog").close();
      try {
        const index = presets.indexOf(preset);
        storePresets(presets.map((item) => item === preset ? {...item, columns: mapping} : item), String(index));
      } catch {
        notify("The CSV loaded, but this browser could not remember the updated mappings.", true);
      }
    }
  } finally {
    get("confirm-mapping").disabled = false;
  }
});
get("save-baseline").addEventListener("click", () => {
  if (busy || !canCompare(currentPeriodResult())) return;
  get("period-name").value = "";
  get("baseline-note").textContent = openedQuestion.baseline
    ? "This replaces the previous baseline. The new result values will be stored in this browser."
    : "Store these result values in this browser to compare them with the next upload.";
  get("baseline-dialog").showModal();
});
get("cancel-baseline").addEventListener("click", () => get("baseline-dialog").close());
get("baseline-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const label = get("period-name").value.trim();
  const result = currentPeriodResult();
  if (!label || !canCompare(result)) return;
  const baseline = {label, source: dataset.name, result};
  if (JSON.stringify(baseline).length > 30_000) {
    get("baseline-note").textContent = "The baseline is too large to save. Use fewer or shorter groups.";
    return;
  }
  const updated = {...openedQuestion, baseline};
  try {
    persistQuestions(savedQuestions.map((entry) => entry === openedQuestion ? updated : entry));
    openedQuestion = updated;
    renderSavedQuestions();
    renderPeriodActions();
    get("baseline-dialog").close();
    notify(`Saved baseline "${label}".`);
  } catch {
    get("baseline-note").textContent = "This browser could not store the baseline.";
  }
});
get("compare-periods").addEventListener("click", () => {
  const baseline = openedQuestion?.baseline;
  const result = currentPeriodResult();
  if (busy || !baseline || !result) return;
  try {
    const rows = comparePeriods(baseline.result, result).map(
      ([label, before, after, delta, percent, state]) =>
        [label, before ?? "—", after ?? "—", delta ?? "—", percent === null ? "—" : formatter.format(percent) + "%", state]);
    const wrap = element("div", undefined, "table-wrap");
    wrap.append(dataTable({
      columns: [result.columns.length === 1 ? "Metric" : result.columns[0],
        baseline.label, "Current", "Change", "Change %", "Status"], rows,
    }));
    get("comparison-body").replaceChildren(
      element("p", `Baseline: ${baseline.source} · Current: ${dataset.name}`, "health-summary"),
      wrap,
      element("p", "Change % uses the absolute baseline as the denominator. Missing values and zero baselines have no percentage.", "comparison-note"),
    );
    get("comparison-dialog").showModal();
  } catch (error) {
    notify(error.message, true);
  }
});
get("file-picker").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  const tableName = get("csv-table-name").value.trim();
  event.target.value = "";
  if (!files.length) return;
  if (files.length > 8 || files.reduce((total, file) => total + file.size, 0) > 12 * 1024 * 1024) {
    notify("Choose at most eight files with a combined size of 12 MB or less.", true);
    return;
  }
  const selectedPreset = get("csv-preset").value;
  if (selectedPreset) {
    if (files.length !== 1 || !/\.csv$/i.test(files[0].name)) {
      notify("Choose one CSV for this preset, or switch to No preset.", true);
      return;
    }
    mapPreset(files[0], presets[Number(selectedPreset)]);
    return;
  }
  switchDataset("/api/dataset", async () => ({
    ...(files.length === 1 && /\.csv$/i.test(files[0].name) && tableName ? {table_name: tableName} : {}),
    files: await Promise.all(files.map(async (file) => ({
      name: file.name, data: base64(new Uint8Array(await file.arrayBuffer())),
    }))),
  }));
});
get("load-sample").addEventListener("click", () => switchDataset("/api/sample", {}));
get("remove-dataset").addEventListener("click", () => switchDataset("/api/remove", {}));
get("repair-demo").addEventListener("click", () => {
  if (busy || !dataset?.sample) return;
  mode.value = "offline";
  notify("The seeded demo introduces a column typo so you can inspect the repair and revalidation.");
  ask(sampleQuestion, true);
});
get("show-table").addEventListener("click", () => {
  preferredView = "table";
  setView(false);
});
get("show-chart").addEventListener("click", () => {
  preferredView = "chart";
  setView(true);
});
get("download-results").addEventListener("click", downloadResults);
get("search-saved").addEventListener("input", renderSavedQuestions);
document.addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    location.hash = "querypilot";
    showService();
    questionInput.focus();
  }
});
get("copy-sql").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(activeEvents.at(-1)?.sql || openedQuestion?.sql || "");
    get("copy-sql").textContent = "Copied";
    setTimeout(() => { get("copy-sql").textContent = "Copy"; }, 1400);
  } catch {
    notify("Select the visible SQL to copy it.", true);
  }
});
mode.addEventListener("change", () => {
  const messages = {
    model: "OpenAI mode sends the question and schema metadata to the configured model. Query result rows stay local.",
    ollama: "Ollama uses Offline rules first and runs Qwen locally for other questions. Start Ollama and download qwen2.5-coder:1.5b once.",
  };
  notify(messages[mode.value] || "");
});

async function initialize() {
  try {
    const stored = JSON.parse(localStorage.getItem(savedKey) || "[]");
    if (Array.isArray(stored)) savedQuestions = stored.filter((entry) =>
      entry && typeof entry.name === "string" && typeof entry.question === "string"
      && typeof entry.sql === "string" && Array.isArray(entry.references));
  } catch {
    notify("Saved questions could not be read from this browser.", true);
  }
  renderSavedQuestions();
  try {
    const stored = JSON.parse(localStorage.getItem(presetKey) || "[]");
    if (Array.isArray(stored)) presets = stored;
  } catch {
    notify("CSV presets could not be read from this browser.", true);
  }
  renderPresets();
  setBusy(true);
  try {
    const data = await json(await fetch("/api/dataset"));
    if (currentProject.sourceId === undefined && currentProject.id === "default") rememberDataset(data.dataset);
    if (currentProject.sourceId !== data.dataset?.id) data.dataset = null;
    setDataset(data);
    if (!dataset && currentProject.sourceId) notify("Reconnect " + currentProject.sourceName + " in Data to continue.");
  } catch {
    notify("The QueryPilot server is unavailable. Start it and reload the page.", true);
  } finally {
    setBusy(false);
  }
  if (dataset?.sample && location.hash === "#querypilot") await ask(sampleQuestion);
}


const investigation = get("investigation");
let investigationVersion = 0;

function clearInvestigation() {
  investigationVersion++;
  get("inv-result").replaceChildren();
  get("inv-run").disabled = false;
}

function investigationColumns() {
  const table = dataset.tables.find(t => t.name === get("inv-table").value);
  for (const field of ["date", "group"]) {
    get("inv-" + field).replaceChildren(...table.columns.map(c => new Option(c.name)));
  }
  const date = table.columns.find(c => /date|time/i.test(c.name));
  if (date) get("inv-date").value = date.name;
  const group = table.columns.find(c => c !== date && /TEXT|CHAR|CLOB/i.test(c.type));
  if (group) get("inv-group").value = group.name;
  get("inv-measure").replaceChildren(new Option("Count rows", ""),
    ...table.columns.filter(c => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(c.type)).map(c => new Option("Total " + c.name, c.name)));
  if (dataset.sample) get("inv-measure").value = "revenue";
}

function showInvestigation(report, options) {
  const number = value => formatter.format(value);
  const signed = value => (value > 0 ? "+" : "") + number(value);
  const result = get("inv-result");
  const heading = element("h3", options.measure ? "Change in total " + options.measure : "Change in row count");
  const cards = element("div", undefined, "inv-totals");
  for (const [label, value] of [[options.before, number(report.totals[0])], [options.after, number(report.totals[1])], ["Net change", signed(report.change)]]) {
    const card = element("div");
    card.append(element("small", label), element("strong", value));
    cards.append(card);
  }
  const groupName = g => g.label === null ? "(missing group)" : String(g.label);
  const top = report.groups[0];
  const caption = element("p", top.delta === 0 ? "Every group had the same total in both months." :
    groupName(top) + " had the largest absolute change (" + signed(top.delta) + ").");
  const scenario = element("section", undefined, "scenario");
  const picker = element("select");
  const label = element("label", "What if you left out one group?");
  label.htmlFor = picker.id = "inv-exclude";
  picker.replaceChildren(...report.groups.map((g, i) => new Option(groupName(g), String(i))));
  const impact = element("p");
  function updateScenario() {
    const item = report.groups[Number(picker.value)];
    impact.textContent = "Without this group in either month, the change would be " + signed(item.remaining) + ".";
  }
  picker.addEventListener("change", updateScenario);
  updateScenario();
  scenario.append(label, picker, impact);
  const wrap = element("div", undefined, "table-wrap");
  wrap.append(dataTable({columns:[options.group, options.before, options.after, "Contribution"],
    rows:report.groups.map(g => [groupName(g), g.before, g.after, g.delta])}));
  const evidence = element("details", undefined, "inv-proof");
  evidence.append(element("summary", "Inspect calculation and SQL"), element("p",
    report.counts.join(" → ") + " matching rows. Each contribution is later minus earlier. Groups absent in one month contribute zero for that month. This measures arithmetic influence only."),
    element("pre", report.sql + "\nParameters: " + report.months.join(", ")));
  result.replaceChildren(heading, cards, caption, scenario, wrap, evidence);
  heading.tabIndex = -1;
  heading.focus();
}

function openInvestigation(metric) {
  if (busy || !dataset) return;
  clearInvestigation();
  get("inv-form").reset();
  get("inv-table").replaceChildren(...dataset.tables.map(t => new Option(t.name)));
  if (metric) get("inv-table").value = metric.table;
  investigationColumns();
  if (metric) {
    get("inv-measure").value = metric.measure;
    if ([...get("inv-group").options].some(option => option.value === metric.group)) {
      get("inv-group").value = metric.group;
    }
  }
  if (dataset.sample) {
    get("inv-before").value = "2026-07";
    get("inv-after").value = "2026-08";
  }
  investigation.showModal();
}
get("launch-investigation").addEventListener("click", () => openInvestigation());
get("inv-table").addEventListener("change", investigationColumns);
get("inv-form").addEventListener("input", clearInvestigation);
investigation.addEventListener("close", clearInvestigation);
get("inv-form").addEventListener("submit", async event => {
  event.preventDefault();
  const version = ++investigationVersion;
  const options = Object.fromEntries(["table","measure","date","group","before","after"].map(key => [key, get("inv-" + key).value]));
  get("inv-run").disabled = true;
  get("inv-result").textContent = "Comparing matching rows…";
  try {
    const report = await json(await post("/api/investigate", {...options, dataset:dataset.id}));
    if (investigation.open && version === investigationVersion) showInvestigation(report, options);
  } catch (error) {
    if (version === investigationVersion) get("inv-result").textContent = error.message;
  } finally {
    if (version === investigationVersion) get("inv-run").disabled = false;
  }
});

const services = {
  home: ["Recent projects", "Choose where to start."],
  data: ["Data center", "Upload files, inspect tables, and check data quality."],
  querypilot: ["QueryPilot", "Ask questions and investigate changes in your data."],
  analytics: ["Analytics", "Build a chart from your active dataset and explore the values behind it."],
  library: ["Question library", "Reopen saved questions and revisit recent runs."],
  reports: ["Reports", "Open your pinned metrics, refresh their values, or print a dashboard."]
};
const dataTools = [get("dataset-tools"), document.querySelector(".schema-section")];
const libraryTools = [get("question-library"), document.querySelector(".history-section")];
const chartStorageKey = projectKey("querypilot.reportCharts.v1");
const motionPreference = matchMedia("(prefers-reduced-motion: no-preference)");
const navMarker = element("span", undefined, "nav-marker");
navMarker.setAttribute("aria-hidden", "true");
let routeMotion = [];

function stopRouteMotion() {
  for (const animation of routeMotion) animation.cancel();
  routeMotion = [];
}
motionPreference.addEventListener("change", stopRouteMotion);

function revealService(page, activeLink, previousBounds) {
  stopRouteMotion();
  activeLink.append(navMarker);
  if (!motionPreference.matches || !page.animate) return;
  const timing = {duration: 290, easing: "cubic-bezier(.2,.75,.2,1)"};
  const next = navMarker.getBoundingClientRect();
  const dx = previousBounds ? previousBounds.left - next.left : 0;
  const dy = previousBounds ? previousBounds.top - next.top : 0;
  if (previousBounds && next.width) {
    routeMotion.push(navMarker.animate([
      {transform: `translate(${dx}px,${dy}px) scaleX(${previousBounds.width / next.width})`},
      {transform: "none"}
    ], timing));
  }
  routeMotion.push(page.animate([
    {opacity: 0.55, transform: `translate(${-Math.sign(dx) * 8}px,6px)`},
    {opacity: 1, transform: "none"}
  ], timing));
}
function showService() {
  const key = Object.hasOwn(services, location.hash.slice(1)) ? location.hash.slice(1) : "home";
  document.body.classList.remove("rail-open");
  if (document.body.dataset.service === key) return;
  const previousBounds = navMarker.isConnected ? navMarker.getBoundingClientRect() : null;
  document.body.dataset.service = key;
  get("analysis-page").hidden = key !== "querypilot";
  get("service-page").hidden = key === "querypilot";
  get("open-dashboard").hidden = key !== "reports";
  get("project-name").textContent = key === "home" ? "Workspace" : currentProject.name;
  document.querySelectorAll(".workspace-nav a").forEach(link => {
    if (link.hash === "#" + key) link.setAttribute("aria-current","page");
    else link.removeAttribute("aria-current");
  });
  const content = get("service-content");
  get("dataset-panel").append(...dataTools, ...libraryTools);
  content.replaceChildren();
  get("service-title").textContent = services[key][0];
  get("service-help").textContent = services[key][1];
  if (key === "home") renderProjects(content);
  if (key === "analytics") mountAnalytics();
  if (key === "data") content.append(...dataTools);
  if (key === "library") content.append(...libraryTools);
  if (key === "reports") renderReportCharts(content);
  revealService(get(key === "querypilot" ? "analysis-page" : "service-page"),
    document.querySelector(".workspace-nav [aria-current]"), previousBounds);
  document.title = services[key][0] + " | QueryPilot Workplace";
}
window.addEventListener("hashchange", () => {
  showService();
  if (document.activeElement === document.body && document.body.dataset.service !== "home") {
    if (document.body.dataset.service === "querypilot") questionInput.focus();
    else get("service-title").focus();
  }
});
showService();

function mountAnalytics() {
  const content = get("service-content");
  content.replaceChildren(get("analytics-template").content.cloneNode(true));
  const form = get("analytics-form");
  const status = get("analytics-status");
  const output = get("analytics-result");
  const table = get("analytics-table");
  const group = get("analytics-group");
  const measure = get("analytics-measure");
  const chartType = get("analytics-type");
  form.hidden = !dataset;
  if (!dataset) {
    const link = element("a", "Open Data");
    link.href = "#data";
    status.append("Load a dataset to build a chart. ", link);
    return;
  }

  table.replaceChildren(...dataset.tables.map(item => new Option(item.name)));
  function populateColumns() {
    const fields = dataset.tables.find(item => item.name === table.value).columns;
    const preferred = fields.find(field => /TEXT|CHAR|CLOB/i.test(field.type));
    group.replaceChildren(...fields.map(field => new Option(field.name)));
    if (preferred) group.value = preferred.name;
    measure.replaceChildren(new Option("Count rows", ""),
      ...fields.filter(field => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(field.type))
        .map(field => new Option("Sum " + field.name, field.name)));
    const scatter = chartType.value === "scatter";
    const histogram = chartType.value === "histogram";
    const raw = scatter || histogram;
    get("analytics-group-label").textContent = scatter ? "X axis" : histogram ? "Numeric field"
      : chartType.value === "line" ? "Date column" : "Break down by";
    get("analytics-measure-label").textContent = scatter ? "Y axis" : "Measure";
    measure.closest("label").hidden = histogram;
    if (chartType.value === "stacked") {
      get("analytics-group-label").textContent = "Group by";
      get("analytics-measure-label").textContent = "Stack by";
      measure.replaceChildren(...fields.map(field => new Option(field.name)));
      measure.value = fields.find(field => field.name !== group.value)?.name || group.value;
    }
    if (raw) {
      const numeric = fields.filter(field => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(field.type));
      group.replaceChildren(...numeric.map(field => new Option(field.name)));
      measure.replaceChildren(...numeric.map(field => new Option(field.name)));
      if (dataset.sample) {
        group.value = "revenue";
        measure.value = "profit";
      } else if (numeric.length > 1) measure.selectedIndex = 1;
    } else if (dataset.sample) measure.value = "revenue";
    if (chartType.value === "line") {
      const date = fields.find(field => /date|time/i.test(field.name));
      if (date) group.value = date.name;
    }
  }
  populateColumns();
  form.querySelector("button").disabled = busy;
  table.addEventListener("change", populateColumns);
  chartType.addEventListener("change", populateColumns);
  form.addEventListener("change", () => {
    output.replaceChildren();
    status.textContent = "Build the chart to apply your selections.";
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    const metric = {table: table.value, group: group.value, measure: measure.value,
      operation: measure.value ? "sum" : "count"};
    const title = measure.selectedOptions[0].text + " by " + metric.group;
    const controls = [...form.querySelectorAll("select")];
    controls.forEach(control => { control.disabled = true; });
    setBusy(true);
    status.textContent = "Calculating…";
    output.replaceChildren();
    try {
      if (chartType.value === "stacked") {
        const fields = [group.value, measure.value];
        const result = await json(await post("/api/analytics-rows", {dataset:dataset.id, table:table.value, fields, stacked:true}));
        const chart = {type:"stacked", title:`Row count by ${fields.join(" and ")}`, source:dataset.name,
          result, created:new Date().toISOString()};
        if (renderStacked(chart, output, status)) {
          output.append(button("Pin chart to Reports", () => pinAnalyticsChart(chart, status), "download-button analytics-pin"));
        }
        return;
      }
      if (["scatter", "histogram"].includes(chartType.value)) {
        const fields = chartType.value === "scatter" ? [group.value, measure.value] : [group.value];
        const result = await json(await post("/api/analytics-rows", {dataset:dataset.id, table:table.value, fields}));
        renderDistribution(chartType.value, result, fields, output, status);
        return;
      }
      const final = (await fetchRun({question: "Build analytics chart", mode: "offline", metric})).at(-1);
      if (final.status !== "completed") throw new Error(final.detail || "Could not calculate this metric.");
      const chart = {type: chartType.value, title, source: dataset.name, result: final.result, metric};
      if (showAnalyticsChart(chart, output, status)) {
        output.append(button("Investigate a change", () => {
          location.hash = "querypilot";
          showService();
          openInvestigation(chart.metric);
        }, "download-button analytics-pin"));
        output.append(button("Pin chart to Reports", () => {
          pinAnalyticsChart(chart, status);
        }, "download-button analytics-pin"));
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      controls.forEach(control => { control.disabled = false; });
      setBusy(false);
    }
  });
}

function renderAnalytics(result, title, output, status) {
  const pairs = result.rows.filter(([, value]) => typeof value === "number" && Number.isFinite(value));
  const visible = [...pairs].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 12);
  status.textContent = visible.length
    ? (result.truncated ? "Partial query results. " : "")
      + `Showing ${visible.length} of ${pairs.length} numeric groups returned, ranked by absolute value.`
    : "This query returned no numeric groups to chart.";
  if (!visible.length) return;

  const range = Math.max(1, ...visible.map(([, value]) => Math.abs(value)));
  const card = element("section", undefined, "analytics-card");
  const selection = element("output", "Select a bar to inspect its value.", "analytics-selection");
  const bars = element("div", undefined, "analytics-bars");
  const groupName = value => value === null ? "(missing group)" : String(value);
  for (const [label, value] of visible) {
    const name = groupName(label);
    const formatted = formatter.format(value);
    const row = button("", () => {
      for (const peer of bars.children) peer.setAttribute("aria-pressed", String(peer === row));
      selection.textContent = name + " · " + formatted;
    }, "analytics-bar");
    row.setAttribute("aria-pressed", "false");
    row.setAttribute("aria-label", name + ": " + formatted);
    const meter = element("meter");
    meter.max = range;
    meter.value = Math.abs(value);
    meter.setAttribute("aria-hidden", "true");
    meter.className = value < 0 ? "negative" : "";
    row.append(element("span", name), meter, element("strong", formatted));
    bars.append(row);
  }
  const details = element("details");
  const table = element("div", undefined, "table-wrap");
  table.append(dataTable({...result, columns: [result.columns[0], "Value"]}));
  details.append(element("summary", "View chart data"), table);
  card.append(element("h2", title), bars, selection, details);
  output.append(card);
}

function readReportCharts() {
  const charts = JSON.parse(localStorage.getItem(chartStorageKey) || "[]");
  return Array.isArray(charts) ? charts : [];
}

function renderReportCharts(container) {
  const section = element("section", undefined, "report-charts");
  section.append(element("h2", "Pinned charts"), button("Print report", printPinnedReport, "download-button"));
  try {
    const charts = readReportCharts();
    if (!charts.length) section.append(element("p", "Pin a chart in Analytics to see it here."));
    for (const [index, chart] of charts.entries()) {
      const card = element("article");
      const status = element("p", undefined, "analytics-status");
      const date = chart.created ? " · " + new Date(chart.created).toLocaleDateString() : "";
      card.append(element("p", chart.source + (chart.metric ? " · Refreshable · Saved result" : " · Saved snapshot") + date, "analytics-status"));
      if (chart.note) card.append(element("p", chart.note, "report-note"));
      if (chart.type === "finding") {
        const table = element("div", undefined, "table-wrap");
        table.append(dataTable(chart.result));
        card.append(element("h3", chart.title), table);
      } else showAnalyticsChart(chart, card, status);
      const controls = element("div", undefined, "report-controls");
      function changeReport(change) {
        try {
          const current = readReportCharts();
          change(current);
          localStorage.setItem(chartStorageKey, JSON.stringify(current));
          section.remove();
          renderReportCharts(container);
        } catch {
          status.textContent = "Could not save the report changes.";
        }
      }
      for (const [label, offset] of [["Move up", -1], ["Move down", 1]]) {
        const other = index + offset;
        const move = button(label, () => !busy && changeReport(items => {
          [items[index], items[other]] = [items[other], items[index]];
        }), "download-button");
        move.disabled = other < 0 || other >= charts.length;
        controls.append(move);
      }
      controls.append(button("Edit finding", () => {
        if (busy) return;
        const note = prompt("Report finding", chart.note || "");
        if (note !== null) changeReport(items => { items[index] = {...items[index], note:note.trim().slice(0, 1000)}; });
      }, "download-button"), button("Remove pinned chart", () => !busy && changeReport(items => {
        items.splice(index, 1);
      }), "download-button"));
      if (chart.metric) controls.append(button("Refresh from active data", async () => {
        if (busy || !dataset) return;
        setBusy(true);
        try {
          const final = (await fetchRun({question:"Refresh report chart", mode:"offline", metric:chart.metric})).at(-1);
          if (final.status !== "completed") throw new Error(final.detail);
          changeReport(items => { items[index] = {...chart, result:final.result, source:dataset.name, created:new Date().toISOString()}; });
        } catch (error) { status.textContent = error.message; }
        finally { setBusy(false); }
      }, "download-button"));
      card.append(status, controls);
      section.append(card);
    }
  } catch {
    section.append(element("p", "Could not read pinned charts from browser storage."));
  }
  container.append(section);
}

function showAnalyticsChart(chart, output, status) {
  const {type, title, result} = chart;
  if (type === "stacked") return renderStacked(chart, output, status);
  if (type !== "line") {
    renderAnalytics(result, title, output, status);
    return Boolean(output.querySelector(".analytics-bars"));
  }

  const points = [];
  for (const [label, value] of result.rows) {
    if (label === null || value === null) continue;
    const time = typeof label === "string" && /^\d{4}-\d{2}-\d{2}$/.test(label) ? Date.parse(label) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== label || !Number.isFinite(value)) {
      status.textContent = "Choose a date column with YYYY-MM-DD values and a numeric measure.";
      return false;
    }
    points.push({label, time, value});
  }
  if (result.truncated || points.length < 2) {
    status.textContent = result.truncated ? "The query returned a partial series. Choose a date column with fewer distinct dates."
      : "A trend line needs at least two dates with numeric values.";
    return false;
  }
  points.sort((a, b) => a.time - b.time);
  const card = element("section", undefined, "analytics-card");
  const canvas = element("canvas", undefined, "trend-chart");
  canvas.width = 840;
  canvas.height = 290;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", title + ", " + points[0].label + " to " + points.at(-1).label);
  const context = canvas.getContext("2d");
  const min = Math.min(...points.map(point => point.value));
  const max = Math.max(...points.map(point => point.value));
  const left = 86, right = 810, top = 22, bottom = 245;
  const scale = Math.max(Math.abs(min), Math.abs(max), 1);
  const spread = max / scale - min / scale;
  const elapsed = points.at(-1).time - points[0].time;
  context.font = "14px system-ui";
  context.fillStyle = "#254940";
  for (let tick = 0; tick <= 4; tick++) {
    const fraction = tick / 4;
    const y = top + fraction * (bottom - top);
    context.strokeStyle = "#d7e7df";
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(right, y);
    context.stroke();
    if (spread || tick === 2) context.fillText(formatter.format(max * (1 - fraction) + min * fraction), 5, y + 4, left - 12);
  }
  context.strokeStyle = "#16765b";
  context.lineWidth = 3;
  context.beginPath();
  for (const [index, point] of points.entries()) {
    const x = left + (point.time - points[0].time) / elapsed * (right - left);
    const y = spread ? bottom - (point.value / scale - min / scale) / spread * (bottom - top) : (top + bottom) / 2;
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  }
  context.stroke();
  context.fillText(points[0].label, left, 272);
  context.textAlign = "right";
  context.fillText(points.at(-1).label, right, 272);
  const details = element("details");
  const table = element("div", undefined, "table-wrap");
  table.append(dataTable({columns: [result.columns[0], "Value"], rows: points.map(p => [p.label, p.value])}));
  details.append(element("summary", "View chart data"), table);
  card.append(element("h2", title), canvas, details);
  output.append(card);
  status.textContent = points.length + " dates shown in chronological order.";
  return true;
}

function storeProject(project) {
  const latest = JSON.parse(localStorage.getItem(projectsKey)) || projects;
  projects = [project, ...latest.filter(item => item.id !== project.id)];
  localStorage.setItem(projectsKey, JSON.stringify(projects));
}

function rememberDataset(source) {
  currentProject.sourceId = source?.id || null;
  currentProject.sourceName = source?.name || "";
  try {
    storeProject(currentProject);
    if (get("project-list")) listProjects();
  } catch {
    notify("Could not save project details in this browser.", true);
  }
}

function enterProject(project) {
  if (busy) return;
  try {
    storeProject(project);
    sessionStorage.setItem("querypilot.active", project.id);
    window.history.replaceState(null, "", "#data");
    location.reload();
  } catch {
    notify("Enable browser storage to open projects.", true);
  }
}

function listProjects() {
  const list = get("project-list");
  list.replaceChildren();
  const search = get("project-search").value.trim().toLowerCase();
  for (const project of projects.filter(item => item.name.toLowerCase().includes(search))) {
    const row = button("", () => enterProject(project), "project-row");
    row.append(element("span", "", "project-icon"), element("strong", project.name),
      element("small", project.sourceName || "Add data"), element("span", "›"));
    const actions = element("div", undefined, "portable-project-row");
    actions.append(row, button("Export", () => exportProject(project), "download-button"));
    list.append(actions);
  }
  if (!list.children.length) list.append(element("p", "No matching projects."));
}

function renderProjects(content) {
  content.append(get("project-home").content.cloneNode(true));
  get("start-project").onclick = () => {
    get("create-project").reset();
    get("new-project").showModal();
  };
  get("sample-project").onclick = async () => {
    if (busy) return;
    if (dataset && !dataset.sample && !confirm("Opening the sample replaces the active upload. You can reconnect the original file later. Continue?")) return;
    setBusy(true);
    try {
      const sample = await json(await post("/api/sample", {}));
      setBusy(false);
      enterProject({id:"sample", name:"Retail sales", sourceId:sample.dataset.id, sourceName:"Retail sales"});
    } catch (error) {
      notify(error.message, true);
      setBusy(false);
    }
  };
  get("project-search").oninput = listProjects;
  get("import-project").onclick = () => get("project-file").click();
  get("project-file").onchange = event => importProject(event.target.files[0]);
  const model = content.querySelector(".sculpture");
  model.onclick = () => model.setAttribute("aria-pressed", String(model.getAttribute("aria-pressed") !== "true"));
  listProjects();
}

get("cancel-project").onclick = () => get("new-project").close();
get("create-project").onsubmit = event => {
  event.preventDefault();
  const name = get("new-name").value.trim();
  if (!name || busy) return;
  get("new-project").close();
  enterProject({id:crypto.randomUUID(), name, sourceId:null});
};
get("preferences").onclick = () => get("preferences-dialog").showModal();
document.querySelector(".studio-rail").addEventListener("click", event => {
  if (event.target.closest("a")) document.body.classList.remove("rail-open");
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") document.body.classList.remove("rail-open");
});
get("appearance").value = document.documentElement.dataset.appearance || "light";
get("appearance").onchange = event => {
  document.documentElement.dataset.appearance = event.target.value;
  try { localStorage.setItem("querypilot.theme", event.target.value); }
  catch { notify("Appearance applies to this session only."); }
};
get("rail-toggle").onclick = () => document.body.classList.toggle(
  matchMedia("(max-width: 780px)").matches ? "rail-open" : "rail-closed");
initialize();

async function configureDesktopUpdates() {
  let desktop;
  try {
    desktop = await json(await fetch("/api/desktop"));
  } catch {
    return; // The browser edition has no desktop host.
  }
  get("desktop-updates").hidden = false;
  const status = get("update-status");
  const check = get("check-update");
  const install = get("install-update");
  status.textContent = "Installed version " + desktop.version;
  check.disabled = !desktop.updates;
  let available = null;
  async function requestUpdate(action) {
    check.disabled = install.disabled = true;
    status.textContent = action === "check" ? "Checking GitHub…" : "Downloading and verifying the installer…";
    try {
      const update = await json(await post("/api/desktop/update", {action, version: available}));
      if (update.started) {
        status.textContent = "Setup opened. Close QueryPilot before continuing in Setup.";
        install.hidden = true;
        return;
      }
      available = update.version;
      install.hidden = !available;
      status.textContent = available ? "Version " + available + " is available." : "No newer Windows release is available.";
    } catch (error) {
      install.hidden = true;
      status.textContent = error.message;
    } finally {
      check.disabled = install.disabled = false;
    }
  }
  check.onclick = () => requestUpdate("check");
  install.onclick = () => requestUpdate("install");
}
configureDesktopUpdates();
try {
  if (localStorage.getItem("querypilot.planner") === "ollama") mode.value = "ollama";
} catch {}
mode.addEventListener("change", () => {
  try { localStorage.setItem("querypilot.planner", mode.value === "ollama" ? "ollama" : "offline"); }
  catch { notify("The planner preference applies to this session only."); }
});

function pinAnalyticsChart(chart, status) {
  try {
    const charts = readReportCharts();
    if (charts.some(item => item.title === chart.title && item.source === chart.source &&
        JSON.stringify(item.result) === JSON.stringify(chart.result))) {
      status.textContent = "This chart is already pinned.";
      return;
    }
    if (charts.length >= 8) throw new Error("Reports holds up to eight chart snapshots.");
    localStorage.setItem(chartStorageKey, JSON.stringify([...charts, {...chart, created:chart.created || new Date().toISOString()}]));
    status.textContent = "Chart snapshot pinned to Reports.";
  } catch (error) {
    status.textContent = error.message || "Could not save the chart in this browser.";
  }
}

function renderDistribution(type, result, fields, output, status) {
  const indices = fields.map(field => result.columns.indexOf(field.slice(0, 150)));
  const rows = result.rows.filter(row => indices.every(index => Number.isFinite(row[index])));
  if (!rows.length) {
    status.textContent = "No rows with numeric values in the selected fields.";
    return;
  }
  status.textContent = result.truncated
    ? `Preview of ${rows.length} rows. The query reached its result limit, so counts and selections cover this preview.`
    : `${rows.length} rows with numeric values. Select a mark to inspect its source rows.`;
  const title = type === "scatter" ? fields[1] + " vs. " + fields[0] : "Distribution of " + fields[0];
  const card = element("section", undefined, "analytics-card");
  const plot = element("div", undefined, type === "scatter" ? "scatter-plot" : "histogram-plot");
  plot.setAttribute("role", "group");
  plot.setAttribute("aria-label", title);
  const evidence = element("section", undefined, "distribution-evidence");

  function addMark(label, matches, className) {
    const mark = button("", () => {
      for (const sibling of plot.children) sibling.setAttribute("aria-pressed", String(sibling === mark));
      const selected = {...result, rows: matches};
      const table = element("div", undefined, "table-wrap");
      table.append(dataTable(selected));
      evidence.replaceChildren(element("h3", label), table,
        button("Pin selection to Reports", () => pinAnalyticsChart({
          type: "finding", title: title + " · " + label, source: dataset.name, result: selected
        }, pinStatus), "download-button analytics-pin"), pinStatus);
    }, className);
    const pinStatus = element("p", undefined, "analytics-status");
    pinStatus.setAttribute("role", "status");
    mark.setAttribute("aria-label", label);
    mark.setAttribute("aria-pressed", "false");
    mark.title = label;
    plot.append(mark);
    return mark;
  }

  function axis(index) {
    const values = rows.map(row => row[index]);
    const min = Math.min(...values), max = Math.max(...values);
    const scale = Math.max(Math.abs(min), Math.abs(max), Number.MIN_VALUE);
    const spread = max / scale - min / scale;
    return {min, max, position: value => spread ? (value / scale - min / scale) / spread : .5};
  }

  const x = axis(indices[0]);
  if (type === "scatter") {
    const y = axis(indices[1]);
    const groups = new Map();
    for (const row of rows) {
      const pair = JSON.stringify(indices.map(index => row[index]));
      if (!groups.has(pair)) groups.set(pair, []);
      groups.get(pair).push(row);
    }
    for (const matches of groups.values()) {
      const [xValue, yValue] = indices.map(index => matches[0][index]);
      const label = `${fields[0]} ${formatter.format(xValue)} · ${fields[1]} ${formatter.format(yValue)} · ${matches.length} rows`;
      const mark = addMark(label, matches, "scatter-point");
      mark.style.left = `${3 + 94 * x.position(xValue)}%`;
      mark.style.bottom = `${3 + 94 * y.position(yValue)}%`;
    }
    card.append(element("h2", title), element("p",
      `${fields[1]} ↑ ${formatter.format(y.min)} to ${formatter.format(y.max)}`, "distribution-axis"), plot,
      element("p", `${fields[0]} → ${formatter.format(x.min)} to ${formatter.format(x.max)}`, "distribution-axis"));
  } else {
    const count = x.min === x.max ? 1 : Math.min(12, Math.ceil(Math.sqrt(rows.length)));
    const bins = Array.from({length:count}, () => []);
    for (const row of rows) {
      const bin = Math.max(0, Math.min(count - 1, Math.floor(x.position(row[indices[0]]) * count)));
      bins[bin].push(row);
    }
    const tallest = Math.max(...bins.map(bin => bin.length));
    const edge = fraction => x.min * (1 - fraction) + x.max * fraction;
    for (const [index, matches] of bins.entries()) {
      const label = `${formatter.format(edge(index / count))}–${formatter.format(edge((index + 1) / count))} · ${matches.length} rows`;
      const mark = addMark(label, matches, "histogram-bin");
      const fill = element("span", String(matches.length));
      fill.style.height = Math.max(8, 100 * matches.length / tallest) + "%";
      mark.append(fill);
    }
    card.append(element("h2", title), plot,
      element("p", `${formatter.format(x.min)} to ${formatter.format(x.max)} · Equal-width bins`, "distribution-axis"));
  }
  card.append(evidence);
  output.append(card);
}

async function approveImport(body) {
  const joins = savedQuestions.filter(entry => entry.join).slice(0, 12);
  const preview = await json(await post("/api/import-preview", {...body, joins:joins.map(entry => entry.join)}));
  const before = new Map(dataset.tables.map(table => [table.name, table]));
  const lines = preview.candidate.tables.map(table => {
    const old = before.get(table.name);
    before.delete(table.name);
    if (!old) return "New table: " + table.name;
    const oldFields = new Map(old.columns.map(field => [field.name, field.type]));
    const changed = table.columns.filter(field => oldFields.get(field.name) !== field.type).map(field => field.name);
    const removed = old.columns.filter(field => !table.columns.some(item => item.name === field.name)).map(field => field.name);
    const counts = old.count === null || table.count === null ? "" : ` · ${old.count} → ${table.count} rows`;
    return table.name + counts + (changed.length ? " · added or changed: " + changed.join(", ") : "")
      + (removed.length ? " · removed: " + removed.join(", ") : "");
  });
  for (const name of before.keys()) lines.push("Removed table: " + name);
  for (const [index, check] of preview.checks.entries()) {
    if (check.error) lines.push(joins[index].name + ": " + check.error);
    else if (check.duplicate || check.unmatched) {
      lines.push(`${joins[index].name}: ${check.duplicate} rows with duplicate matches, ${check.unmatched} unmatched rows.`);
    }
  }
  return confirm("Review data replacement\n\n" + [...lines, ...preview.candidate.warnings].join("\n") + "\n\nReplace the active dataset?");
}

function storedProjectList(key, project) {
  return JSON.parse(localStorage.getItem(project.id === "default" ? key : key + "." + project.id) || "[]");
}

async function exportProject(project) {
  if (busy) return;
  try {
    const source = project.id === currentProject.id && dataset &&
      confirm("Include a copy of the active dataset? Cancel exports the project metadata and saved results only.")
      ? await json(await fetch("/api/project-source?" + new URLSearchParams({dataset:dataset.id}))) : null;
    const bundle = {format:"querypilot-project", version:1, name:project.name,
      sourceName:project.sourceName, sample:project.sourceId === "retail", source,
      questions:storedProjectList("querypilot.saved-questions.v1", project),
      charts:storedProjectList("querypilot.reportCharts.v1", project)};
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], {type:"application/json"}));
    const link = element("a");
    link.href = url;
    link.download = "querypilot-project.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { notify(error.message, true); }
}

async function importProject(file) {
  if (!file || busy) return;
  setBusy(true);
  try {
    if (file.size > 24 * 1024 * 1024) throw new Error("The project exceeds the 24 MB import limit.");
    const bundle = JSON.parse(await file.text());
    if (bundle?.format !== "querypilot-project" || bundle.version !== 1 ||
        typeof bundle.name !== "string" || !bundle.name.trim() ||
        !Array.isArray(bundle.questions) || bundle.questions.length > 100 ||
        !Array.isArray(bundle.charts) || bundle.charts.length > 8) {
      throw new Error("Choose a QueryPilot project export.");
    }
    if (bundle.questions.some(entry => !entry || typeof entry.name !== "string" ||
        typeof entry.question !== "string" || typeof entry.sql !== "string" ||
        !Array.isArray(entry.references) || entry.references.some(ref => !Array.isArray(ref) || ref.length !== 3) ||
        (entry.tags && (!Array.isArray(entry.tags) || entry.tags.some(tag => typeof tag !== "string")))) ||
        bundle.charts.some(chart => !chart || typeof chart.title !== "string" ||
          !["bar", "line", "finding", "stacked"].includes(chart.type) ||
          !Array.isArray(chart.result?.columns) || !Array.isArray(chart.result?.rows) ||
          chart.result.rows.some(row => !Array.isArray(row)))) {
      throw new Error("The project contains invalid saved items.");
    }
    if ((bundle.source || bundle.sample) && dataset && !dataset.sample &&
        !confirm("Open the imported dataset in place of the current upload?")) return;
    const project = {id:crypto.randomUUID(), name:bundle.name.trim().slice(0, 70),
      sourceId:null, sourceName:String(bundle.sourceName || "").slice(0, 200)};
    const questionsKey = "querypilot.saved-questions.v1." + project.id;
    const chartsKey = "querypilot.reportCharts.v1." + project.id;
    try {
      localStorage.setItem(questionsKey, JSON.stringify(bundle.questions));
      localStorage.setItem(chartsKey, JSON.stringify(bundle.charts));
      if (bundle.source || bundle.sample) {
        const data = bundle.source
          ? await json(await post("/api/dataset", {files:[bundle.source]}))
          : await json(await post("/api/sample", {}));
        project.sourceId = data.dataset.id;
        project.sourceName = data.dataset.name;
      }
      setBusy(false);
      enterProject(project);
    } catch (error) {
      localStorage.removeItem(questionsKey);
      localStorage.removeItem(chartsKey);
      throw error;
    }
  } catch (error) { notify(error.message, true); }
  finally {
    setBusy(false);
    if (get("project-file")) get("project-file").value = "";
  }
}

function renderStacked(chart, output, status) {
  const {result, title} = chart;
  if (!result.rows.length || result.truncated) {
    status.textContent = result.truncated ? "Too many group combinations. Choose broader categories." : "No groups to chart.";
    return false;
  }
  const groups = new Map();
  const categories = new Map();
  for (const [group, category, count] of result.rows) {
    if (!groups.has(group)) groups.set(group, []);
    if (!categories.has(category)) categories.set(category, categories.size);
    groups.get(group).push([category, count]);
  }
  const name = value => value === null ? "(missing)" : String(value);
  const totals = [...groups.values()].map(items => items.reduce((sum, [, count]) => sum + count, 0));
  const max = Math.max(...totals);
  const card = element("section", undefined, "analytics-card");
  card.append(element("h2", title));
  const selected = element("p", "Select a segment to see its row count.", "analytics-status");
  selected.setAttribute("role", "status");
  for (const [group, items] of groups) {
    const row = element("div", undefined, "stacked-row");
    const bar = element("div", undefined, "stacked-track");
    for (const [category, count] of items) {
      const label = `${name(group)} · ${name(category)} · ${formatter.format(count)} rows`;
      const segment = button("", () => { selected.textContent = label; }, "stacked-segment");
      segment.setAttribute("aria-label", label);
      segment.title = label;
      segment.style.width = 100 * count / max + "%";
      segment.style.backgroundColor = `hsl(${(categories.get(category) * 137 + 230) % 360} 58% 44%)`;
      bar.append(segment);
    }
    row.append(element("span", name(group)), bar);
    card.append(row);
  }
  const details = element("details");
  const wrap = element("div", undefined, "table-wrap");
  wrap.append(dataTable({...result, columns:[...result.columns.slice(0,2), "Rows"]}));
  details.append(element("summary", "View chart data"), wrap);
  card.append(selected, details);
  output.append(card);
  status.textContent = `${groups.size} groups across ${categories.size} categories.`;
  return true;
}

function printPinnedReport() {
  const source = document.querySelector(".report-charts");
  const copy = source.cloneNode(true);
  copy.querySelectorAll(".report-controls, .report-charts > button").forEach(node => node.remove());
  copy.querySelectorAll("details").forEach(node => { node.open = true; });
  const originalCanvases = source.querySelectorAll("canvas");
  copy.querySelectorAll("canvas").forEach((canvas, index) => canvas.getContext("2d").drawImage(originalCanvases[index], 0, 0));
  get("print-report").replaceChildren(element("h1", currentProject.name), copy);
  document.body.classList.add("printing-dashboard");
  try { window.print(); }
  finally { document.body.classList.remove("printing-dashboard"); }
}
