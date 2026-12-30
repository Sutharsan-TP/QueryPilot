"use strict";

import {canCompare, comparePeriods} from "./period.mjs";
import {agentPatchApplied, undoAgentPatch, workspaceRecipeSteps, workflowOrder} from "./agent_history.mjs";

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
  applyTheme(localStorage.getItem("querypilot.theme") || "system");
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
    return true;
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
  if (document.body.dataset.service === "data") renderLineage();
  applyGeminiAvailability(data.gemini_setup);
  if (data.gemini && localStorage.getItem("querypilot.planner") === "gemini") mode.value = "gemini";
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
  if (document.body.dataset.service === "workflows") renderWorkflows(get("service-content"));
  if (document.body.dataset.service === "scenarios") {
    const page = get("service-content");
    page.querySelector(".scenario-source")?.remove();
    const form = page.querySelector(".scenario-lab");
    if (dataset && form) {
      mountScenarioSource(page,[...form.querySelectorAll('input[type="number"]')],() => form.oninput());
    }
  }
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
  get("answer-checks").replaceChildren();
  if (finished && final) renderAnswerChecks(final, events);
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
    [entry.name, entry.question, entry.definition, entry.folder, ...(entry.tags || [])].some((text) => text?.toLowerCase().includes(search)));
  if (!matches.length) list.append(element("p", "No saved questions match.", "side-empty"));
  let activeFolder;
  for (const entry of matches.sort((a,b) => (a.folder || "").localeCompare(b.folder || ""))) {
    if (entry.folder && entry.folder !== activeFolder) {
      activeFolder = entry.folder;
      list.append(element("h3",activeFolder,"library-folder"));
    }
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
    const folder = button("Folder", () => {
      if (busy) return;
      const name = prompt("Move to folder. Leave blank to clear.", entry.folder || "");
      if (name === null) return;
      const updated = {...entry, folder:name.trim().slice(0,60)};
      try {
        persistQuestions(savedQuestions.map(item => item === entry ? updated : item));
        if (openedQuestion === entry) openedQuestion = updated;
      } catch (error) { notify(error.message,true); }
    },"plain-side");
    list.append(item, tags, folder);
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

async function ask(question, seeded = false, saved = null, metric = null, followup = null, join = null, requestedMode = null, agentReadOnly = false) {
  if (busy || !dataset || !question.trim()) return;
  if ((!saved || followup) && openedQuestion) selectSaved(null);
  questionInput.value = question;
  const autoReport = !agentReadOnly && get("auto-report").checked;
  setBusy(true);
  activeEvents = [];
  selectedHistory = null;
  renderHistory();
  render(activeEvents, true);
  try {
    const selectedMode = saved || metric || join ? "offline" : (requestedMode || mode.value);
    const payload = saved ? savedPayload(saved) : {question, mode: selectedMode, repair_demo: seeded, metric};
    if (followup) payload.followup = followup;
    if (join) payload.join = join;
    activeEvents = await fetchRun(payload, (events) => {
      activeEvents = events;
      render(events, true);
    });
    const completed = activeEvents.at(-1);
    if (autoReport && completed?.status === "completed" && completed.result) {
      const status = element("span");
      pinAnalyticsChart({type:"finding", title:question.slice(0,140), source:dataset.name,
        result:completed.result, sql:completed.sql, note:completed.detail}, status);
      notify(status.textContent);
    }
    if (!agentReadOnly && saved && !followup && completed?.status === "completed") {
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
    return completed;
  } catch (error) {
    if (agentReadOnly) throw error;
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
    if (get("keep-source").checked) {
      try {
        displayRevision(path === "/api/dataset"
          ? await archiveSource(body, result.dataset)
          : await revisionStore(currentProject, () => ({version:1})));
      } catch {
        notify("Active data changed but local history could not be updated. Clear local copies before reopening.", true);
      }
    }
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
  populateDefinitions();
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
  const metric = metricFields();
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
    trim:get("trim-import").checked,
    files: await Promise.all(files.map(async (file) => ({
      name: file.name, data: base64(new Uint8Array(await file.arrayBuffer())),
    }))),
  }));
});
get("load-sample").addEventListener("click", () => {
  if (!get("keep-source").checked || confirm("Replace the source and erase local upload history for this project?"))
    switchDataset("/api/sample", {});
});
get("remove-dataset").addEventListener("click", () => {
  if (confirm("Remove the active dataset and local upload copies? Saved results will remain."))
    switchDataset("/api/remove", {});
});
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
    showQuickSwitcher();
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
    gemini: "Gemini may receive your question and schema when Offline rules need help. Result rows stay on this device.",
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
    let data = await json(await fetch("/api/dataset"));
    try {
      const record = await revisionStore(currentProject);
      displayRevision(record);
      const saved = record?.current;
      if (currentProject.sourceId !== data.dataset?.id) {
        if (currentProject.sourceId === "retail") data = await json(await post("/api/sample", {}));
        else if (saved && saved.id === (currentProject.revisionId || currentProject.sourceId)) {
          data = await json(await post("/api/dataset", saved.body));
          rememberDataset(data.dataset, saved.id);
        }
      }
    } catch {
      get("revision-status").textContent = "Recovery unavailable";
      notify("Local recovery unavailable. Reconnect your file in Data.", true);
    }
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
  try {
    const pending = JSON.parse(sessionStorage.getItem("querypilot.open-item"));
    sessionStorage.removeItem("querypilot.open-item");
    if (pending?.project === currentProject.id && location.hash === "#" + pending.route) {
      if (pending.route === "querypilot" && savedQuestions[pending.itemIndex]) selectSaved(savedQuestions[pending.itemIndex]);
      if (pending.route === "reports") focusReport(pending.itemIndex);
    }
  } catch { /* Opening the project does not depend on a saved destination. */ }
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
  const proof = element("div", undefined, "table-wrap");
  const inspect = button("Inspect matching rows", async () => {
    const item = report.groups[Number(picker.value)];
    inspect.disabled = picker.disabled = true;
    try {
      const rows = await json(await post("/api/analytics-rows", {dataset:dataset.id,
        table:options.table, fields:[options.group], matches:[item.label], date:options.date, months:report.months}));
      proof.replaceChildren(element("p", groupName(item) + " · " + rows.rows.length +
        (rows.truncated ? " rows shown · preview limit reached" : " matching rows")), dataTable(rows));
    } catch (error) { proof.textContent = error.message; }
    finally { inspect.disabled = picker.disabled = false; }
  }, "download-button");
  picker.addEventListener("change", () => proof.replaceChildren());
  scenario.append(label, picker, impact, inspect, proof);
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
  if (metric && !dataset.tables.some(table => table.name === metric.table)) {
    alert("Reconnect the chart’s source table to investigate this change.");
    return;
  }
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

const canvasHistory = {back:[], forward:[]};
const services = {
  home: ["Recent projects", "Choose where to start."],
  data: ["Data center", "Upload files, inspect tables, and check data quality."],
  querypilot: ["QueryPilot", "Ask questions and investigate changes in your data."],
  analytics: ["Analytics", "Build a chart from your active dataset and explore the values behind it."],
  library: ["Question library", "Reopen saved questions and revisit recent runs."],
  canvas: ["Dashboard canvas", "Arrange and resize charts."],
  developer: ["Developer Mode", "Review and apply edits to a local QueryPilot checkout."],
  agent: ["Agent", "Review and run a local CSV comparison."],
  workflows: ["Workflows", "Run a local analysis across a dataset."],
  scenarios: ["Scenario Lab", "Explore how changes to inputs affect revenue."],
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
  if (key === "data") {
    content.append(...dataTools);
    renderLineage();
  }
  if (key === "library") content.append(...libraryTools);
  if (key === "reports") renderReportCharts(content);
  if (key === "canvas") renderCanvas(content);
  if (key === "agent") mountAgentPanel(content);
  if (key === "developer") mountDeveloperMode(content);
  if (key === "workflows") renderWorkflows(content);
  if (key === "scenarios") renderScenarios(content);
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
    const histogram = ["histogram","box"].includes(chartType.value);
    const raw = scatter || histogram;
    get("analytics-group-label").textContent = scatter ? "X axis" : histogram ? "Numeric field"
      : ["line","area"].includes(chartType.value) ? "Date column" : "Break down by";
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
    if (["line","area"].includes(chartType.value)) {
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
    if (!group.value || (chartType.value === "scatter" && !measure.value)) {
      status.textContent = "Choose numeric fields available in this table.";
      return;
    }
    const title = (measure.selectedOptions[0]?.text || "Rows") + " by " + metric.group;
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
        if (renderStacked(chart, output, status, {table:table.value, fields})) {
          output.append(button("Pin chart to Reports", () => pinAnalyticsChart(chart, status), "download-button analytics-pin"));
        }
        return;
      }
      if (chartType.value === "box") {
        const result = await json(await post("/api/analytics-rows", {dataset:dataset.id, table:table.value, fields:[group.value]}));
        const index = result.columns.indexOf(group.value.slice(0,150));
        const chart = {type:"box",title:group.value + " distribution",source:dataset.name,
          result:{...result,columns:[group.value],rows:result.rows.map(row => [row[index]])}};
        if (showAnalyticsChart(chart,output,status)) output.append(button("Pin to Reports", () => pinAnalyticsChart(chart,status),"download-button"));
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
      const chart = {type: chartType.value, title, source: dataset.name, result: final.result, metric, sql:final.sql};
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
  const toolbar = element("div", undefined, "report-controls");
  toolbar.append(button("Page preview", () => previewPinnedReport(false), "download-button"),
    button("Presentation mode", () => previewPinnedReport(true), "download-button"),
    button("Print report", printPinnedReport, "download-button"),
    button("Open evidence story", openEvidenceStory, "download-button"));
  const titleKey = projectKey("querypilot.reportTitle");
  const branding = element("input");
  branding.value = localStorage.getItem(titleKey) || currentProject.name;
  branding.setAttribute("aria-label","Printed report title");
  branding.maxLength = 100;
  toolbar.prepend(branding,button("Save title", () => {
    localStorage.setItem(titleKey,branding.value.trim());
    notify("Report title saved.");
  },"download-button"));
  section.append(element("h2", "Pinned charts"), toolbar);
  showCsvReportDraft(section);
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
        showComparisonChart(chart, card);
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
      const note = element("textarea");
      note.maxLength = 1000;
      note.rows = 2;
      note.value = chart.note || "";
      note.setAttribute("aria-label", "Finding for " + chart.title);
      note.placeholder = "Add a finding";
      controls.append(note, button("Save finding", () => {
        if (!busy) changeReport(items => { items[index] = {...items[index], note:note.value.trim()}; });
      }, "download-button"), button("Remove pinned chart", () => !busy && changeReport(items => {
        items.splice(index, 1);
      }), "download-button"));
      if (chart.metric) controls.append(button("Refresh from active data", async () => {
        if (busy || !dataset) return;
        setBusy(true);
        try {
          const final = (await fetchRun({question:"Refresh report chart", mode:"offline", metric:chart.metric})).at(-1);
          if (final.status !== "completed") throw new Error(final.detail);
          changeReport(items => { items[index] = {...chart, result:final.result, sql:final.sql, source:dataset.name, refreshed:new Date().toISOString()}; });
        } catch (error) { status.textContent = error.message; }
        finally { setBusy(false); }
      }, "download-button"));
      const title = element("input");
      title.value = chart.title;
      title.maxLength = 140;
      title.setAttribute("aria-label", "Report section title");
      controls.prepend(title, button("Rename", () => {
        if (!busy && title.value.trim()) changeReport(items => { items[index].title = title.value.trim(); });
      }, "download-button"));
      const trace = element("details", undefined, "calculation");
      const evidence = element("div", undefined, "table-wrap");
      evidence.append(dataTable(chart.result));
      trace.append(element("summary", chart.metric ? "See calculation" : "See saved evidence"),
        element("p", [chart.source, chart.metric?.table, chart.metric?.operation, chart.metric?.measure,
          chart.metric?.group, chart.title].filter(Boolean).join(" → ")));
      if (chart.sql) trace.append(element("pre",chart.sql));
      trace.append(evidence);
      if (chart.metric) {
        trace.append(button("Investigate change", () => openInvestigation(chart.metric), "download-button"),
          button("Freeze as snapshot", () => !busy && changeReport(items => {
            items[index].frozenMetric = chart.metric;
            delete items[index].metric;
          }), "download-button"));
      } else if (chart.frozenMetric) {
        trace.append(button("Enable refresh", () => !busy && changeReport(items => {
          items[index].metric = chart.frozenMetric;
          delete items[index].frozenMetric;
        }), "download-button"));
      }
      card.append(status, trace, controls);
      section.append(card);
    }
  } catch {
    section.append(element("p", "Could not read pinned charts from browser storage."));
  }
  container.append(section);
}

function showAnalyticsChart(chart, output, status) {
  const {type, title, result} = chart;
  if (["donut","waterfall","heatmap","treemap","box"].includes(type)) return renderExtraChart(chart, output, status);
  if (type === "stacked") return renderStacked(chart, output, status);
  if (!["line","area"].includes(type)) {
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
  if (type === "area") {
    context.lineTo(right,bottom);
    context.lineTo(left,bottom);
    context.closePath();
    context.fillStyle = "#16765b26";
    context.fill();
    context.fillStyle = "#254940";
  }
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

function rememberDataset(source, revisionId = source?.id) {
  currentProject.revisionId = revisionId || null;
  currentProject.sourceId = source?.id || null;
  currentProject.sourceName = source?.name || "";
  try {
    storeProject(currentProject);
    if (get("project-list")) listProjects();
  } catch {
    notify("Could not save project details in this browser.", true);
  }
}

function enterProject(project, route = "data", itemIndex = null) {
  if (busy) return;
  try {
    storeProject(project);
    sessionStorage.setItem("querypilot.active", project.id);
    if (itemIndex === null) sessionStorage.removeItem("querypilot.open-item");
    else sessionStorage.setItem("querypilot.open-item", JSON.stringify({project:project.id, route, itemIndex}));
    window.history.replaceState(null, "", "#" + route);
    location.reload();
  } catch {
    notify("Enable browser storage to open projects.", true);
  }
}

function listProjects() {
  const list = get("project-list");
  list.replaceChildren();
  const search = get("project-search").value.trim().toLowerCase();
  for (const project of orderedProjects().filter(item => item.name.toLowerCase().includes(search))) {
    const row = button("", () => enterProject(project), "project-row");
    row.append(element("span", "", "project-icon"), element("strong", project.name),
      element("small", project.sourceName || "Add data"), element("span", "›"));
    const actions = element("div", undefined, "portable-project-row");
    const star = button(project.favourite ? "★" : "☆", () => {
      if (busy) return;
      project.favourite = !project.favourite;
      storeProject(project);
      renderFavourites();
      listProjects();
    }, "download-button favourite");
    star.setAttribute("aria-label", "Favourite " + project.name);
    star.setAttribute("aria-pressed", String(Boolean(project.favourite)));
    actions.append(row, star, button("Export", () => exportProject(project), "download-button"));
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
    if (dataset && !dataset.sample && !get("keep-source").checked && !confirm("Opening the sample replaces the temporary upload. Continue?")) return;
    setBusy(true);
    try {
      const existing = projects.find(item => item.id === "sample");
      if (existing && existing.sourceId !== "retail") {
        setBusy(false);
        enterProject(existing);
        return;
      }
      const sample = await json(await post("/api/sample", {}));
      setBusy(false);
      enterProject({id:"sample", name:"Retail sales", favourite:existing?.favourite,
        sourceId:sample.dataset.id, sourceName:"Retail sales"});
    } catch (error) {
      notify(error.message, true);
      setBusy(false);
    }
  };
  get("sample-project").after(button("Sample walkthrough", () => get("sample-guide").showModal(),"download-button"));
  get("guide-launch").onclick = () => {
    get("sample-guide").close();
    get("sample-project").click();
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
get("appearance").value = localStorage.getItem("querypilot.theme") || "system";
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(get("appearance").value));
get("appearance").onchange = event => {
  applyTheme(event.target.value);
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
  get("installed-version").textContent = "Installed version " + desktop.version;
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
      available = null;
      install.hidden = true;
      status.textContent = error.message;
    } finally {
      check.disabled = !desktop.updates;
      install.disabled = !available;
    }
  }
  check.onclick = () => requestUpdate("check");
  install.onclick = () => requestUpdate("install");
}
configureDesktopUpdates();
configureGeminiSettings();
try {
  if (localStorage.getItem("querypilot.planner") === "ollama") mode.value = "ollama";
} catch {}
mode.addEventListener("change", () => {
  try { localStorage.setItem("querypilot.planner", ["ollama","gemini"].includes(mode.value) ? mode.value : "offline"); }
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
    localStorage.setItem(chartStorageKey, JSON.stringify([...charts, {...chart, id:chart.id || crypto.randomUUID(), created:chart.created || new Date().toISOString()}]));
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
  const evidence = element("details", undefined, "distribution-evidence");
  const evidenceBody = element("div", undefined, "inspector-body");
  const evidenceLabel = element("summary", "Inspect selection");
  evidence.append(evidenceLabel, evidenceBody);
  evidenceBody.append(element("p", "Select a point or bin to see matching rows."));
  evidence.open = matchMedia("(min-width: 900px)").matches;

  function addMark(label, matches, className) {
    const mark = button("", () => {
      for (const sibling of plot.children) sibling.setAttribute("aria-pressed", String(sibling === mark));
      const selected = {...result, rows: matches};
      const table = element("div", undefined, "table-wrap");
      table.append(dataTable(selected));
      evidence.open = true;
      evidenceBody.replaceChildren(element("h3", label), table,
        button("Pin selection to Reports", () => pinAnalyticsChart({
          type: "finding", title: title + " · " + label, source: dataset.name, result: selected
        }, pinStatus), "download-button analytics-pin"), pinStatus);
      if (matchMedia("(max-width: 899px)").matches) evidenceLabel.focus();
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
  const layout = element("div", undefined, "chart-inspector-layout");
  layout.append(card, evidence);
  output.append(layout);
}

async function approveImport(body) {
  const joins = savedQuestions.filter(entry => entry.join).slice(0, 12);
  const charts = readReportCharts();
  const tracked = [...definitions(), ...charts.filter(chart => chart.metric).map(chart => ({name:chart.title, metric:chart.metric}))];
  const preview = await json(await post("/api/import-preview", {...body, expected_dataset:dataset.id, metrics:tracked.map(item => item.metric), joins:joins.map(entry => entry.join)}));
  const review = get("replacement-review");
  const content = get("replacement-content");
  const before = new Map(dataset.tables.map(table => [table.name, table]));
  const incoming = new Map(preview.candidate.tables.map(table => [table.name, table]));
  const changes = [];
  for (const name of new Set([...before.keys(), ...incoming.keys()])) {
    const current = before.get(name), next = incoming.get(name);
    const display = table => table ? table.count ?? "Unavailable" : "—";
    const columns = new Map(current?.columns.map(field => [field.name, field.type]));
    const added = (next?.columns || []).filter(field => columns.get(field.name) !== field.type).map(field => field.name);
    const removed = (current?.columns || []).filter(field => !next?.columns.some(item => item.name === field.name)).map(field => field.name);
    const summary = [added.length && "Added or changed: " + added.join(", "),
      removed.length && "Removed: " + removed.join(", ")].filter(Boolean).join(" · ");
    changes.push([name, display(current), display(next), summary || "—"]);
  }
  const table = element("div", undefined, "table-wrap");
  table.append(dataTable({columns:["Table","Current rows","Incoming rows","Column changes"],rows:changes}));
  content.replaceChildren(table);
  if (preview.impact.length) {
    const display = item => item?.error || (item?.value == null ? "—" : item.value.toLocaleString());
    const rows = preview.impact.map(({before,after}, i) => {
      const delta = Number.isFinite(before?.value) && Number.isFinite(after?.value)
        ? (after.value - before.value).toLocaleString(undefined,{signDisplay:"exceptZero"}) : "—";
      return [tracked[i].name, display(before), display(after), delta];
    });
    const wrap = element("div", undefined, "table-wrap");
    wrap.append(dataTable({columns:["Metric · all rows","Current","Incoming","Change"],rows}));
    content.append(element("h3","Metric impact"), wrap);
  }
  if (charts.length) content.append(element("p","Pinned results stay unchanged until refreshed. Snapshots keep their original data."));
  for (const [index, check] of preview.checks.entries()) {
    if (check.error || check.duplicate || check.unmatched) {
      const warning = element("section", undefined, "replacement-warning");
      warning.append(element("strong", joins[index].name), element("p", check.error ||
        `${check.duplicate} rows with duplicate matches · ${check.unmatched} unmatched rows · ${check.extra_rows} extra join rows`));
      content.append(warning);
    }
  }
  const affected = savedQuestions.filter(entry => entry.references.some(([table, column, type]) =>
    !incoming.has(table) || (column && !incoming.get(table).columns.some(field => field.name === column && field.type === type))));
  if (affected.length) {
    const list = element("ul");
    for (const entry of affected) list.append(element("li", entry.name));
    content.append(element("h3", "Saved questions with changed source fields"), list);
  }
  for (const warning of preview.candidate.warnings) content.append(element("p", warning, "replacement-warning"));
  review.returnValue = "cancel";
  review.showModal();
  return new Promise(resolve => review.addEventListener("close", () => resolve(review.returnValue === "replace"), {once:true}));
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
    const bundle = {format:"querypilot-project", version:2, name:project.name,
      metrics:storedProjectList("querypilot.metrics.v1", project),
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
    if (bundle?.format !== "querypilot-project" || ![1,2].includes(bundle.version) ||
        typeof bundle.name !== "string" || !bundle.name.trim() ||
        !Array.isArray(bundle.questions) || bundle.questions.length > 100 ||
        !Array.isArray(bundle.charts) || bundle.charts.length > 8) {
      throw new Error("Choose a QueryPilot project export.");
    }
    const metrics = bundle.version === 2 ? bundle.metrics : [];
    if (!Array.isArray(metrics) || metrics.length > 8 || metrics.some(item =>
      typeof item?.name !== "string" || typeof item.metric?.table !== "string" ||
      !["count","sum","average","difference"].includes(item.metric.operation))) {
      throw new Error("Invalid project metric definitions.");
    }
    if (bundle.questions.some(entry => !entry || typeof entry.name !== "string" ||
        typeof entry.question !== "string" || typeof entry.sql !== "string" ||
        !Array.isArray(entry.references) || entry.references.some(ref => !Array.isArray(ref) || ref.length !== 3) ||
        (entry.tags && (!Array.isArray(entry.tags) || entry.tags.some(tag => typeof tag !== "string")))) ||
        bundle.charts.some(chart => !chart || typeof chart.title !== "string" ||
          !["bar","line","area","finding","stacked","donut","waterfall","heatmap","treemap","box"].includes(chart.type) ||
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
      localStorage.setItem("querypilot.metrics.v1." + project.id, JSON.stringify(metrics));
      localStorage.setItem(questionsKey, JSON.stringify(bundle.questions));
      localStorage.setItem(chartsKey, JSON.stringify(bundle.charts));
      if (bundle.source || bundle.sample) {
        const data = bundle.source
          ? await json(await post("/api/dataset", {files:[bundle.source]}))
          : await json(await post("/api/sample", {}));
        project.sourceId = data.dataset.id;
        project.sourceName = data.dataset.name;
        if (bundle.source && confirm("Keep a local copy of this project’s dataset for automatic reopening?"))
          await archiveSource({files:[bundle.source]}, data.dataset, project);
      }
      setBusy(false);
      enterProject(project);
    } catch (error) {
      localStorage.removeItem("querypilot.metrics.v1." + project.id);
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

function renderStacked(chart, output, status, selectionQuery) {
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
  const selected = element("p", "Select a segment to inspect it.", "analytics-status");
  const inspector = element("details", undefined, "distribution-evidence");
  const heading = element("summary", "Inspect selection");
  const evidence = element("div", undefined, "inspector-body");
  inspector.append(heading, selected, evidence);
  inspector.open = matchMedia("(min-width: 900px)").matches;
  let selectionVersion = 0;
  selected.setAttribute("role", "status");
  for (const [group, items] of groups) {
    const row = element("div", undefined, "stacked-row");
    const bar = element("div", undefined, "stacked-track");
    for (const [category, count] of items) {
      const label = `${name(group)} · ${name(category)} · ${formatter.format(count)} rows`;
      const segment = button("", async () => {
        const version = ++selectionVersion;
        selected.textContent = label;
        inspector.open = true;
        evidence.replaceChildren();
        if (!selectionQuery) return;
        const activeDataset = dataset;
        try {
          const rows = await json(await post("/api/analytics-rows", {
            ...selectionQuery, dataset:activeDataset.id, matches:[group, category]
          }));
          if (version !== selectionVersion || dataset !== activeDataset || !card.isConnected) return;
          const table = element("div", undefined, "table-wrap");
          table.append(dataTable(rows));
          if (rows.truncated) selected.textContent += " · Row preview limit reached";
          evidence.append(table, button("Pin selection to Reports", () => pinAnalyticsChart({
            type:"finding", title:title + " · " + label, source:activeDataset.name, result:rows
          }, selected), "download-button analytics-pin"));
          if (matchMedia("(max-width: 899px)").matches) heading.focus();
        } catch (error) {
          if (version === selectionVersion) selected.textContent = error.message;
        }
      }, "stacked-segment");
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
  card.append(details);
  if (selectionQuery) {
    const layout = element("div", undefined, "chart-inspector-layout");
    layout.append(card, inspector);
    output.append(layout);
  } else {
    card.append(selected);
    output.append(card);
  }
  status.textContent = `${groups.size} groups across ${categories.size} categories.`;
  return true;
}

function copyReportPages() {
  const source = document.querySelector(".report-charts");
  return [...source.querySelectorAll(":scope > article")].map(article => {
    const copy = article.cloneNode(true);
    copy.classList.add("report-page");
    copy.querySelectorAll(".report-controls, .calculation").forEach(node => node.remove());
    const originalCanvases = article.querySelectorAll("canvas");
    copy.querySelectorAll("canvas").forEach((canvas, index) =>
      canvas.getContext("2d").drawImage(originalCanvases[index], 0, 0));
    return copy;
  });
}

function reportTitle() {
  return localStorage.getItem(projectKey("querypilot.reportTitle")) || currentProject.name;
}

function previewPinnedReport(presentation) {
  const dialog = get("report-preview");
  dialog.classList.toggle("presentation", presentation);
  get("report-preview-heading").textContent = presentation ? reportTitle() : "Report page preview";
  const pages = copyReportPages();
  get("report-preview-content").replaceChildren(...(pages.length ? pages : [element("p", "Pin charts to start a report.")]));
  dialog.showModal();
}

function printPinnedReport() {
  const pages = copyReportPages();
  if (!pages.length) { notify("Pin charts to start a report."); return; }
  get("print-report").replaceChildren(element("h1", reportTitle()), ...pages);
  document.body.classList.add("printing-dashboard");
  try { window.print(); }
  finally { document.body.classList.remove("printing-dashboard"); }
}

function showQuickSwitcher() {
  const dialog = get("quick-switcher");
  if (dialog.open || document.querySelector("dialog[open]")) return;
  get("switcher-search").value = "";
  renderQuickSwitcher();
  dialog.showModal();
  get("switcher-search").focus();
}

function renderQuickSwitcher() {
  const target = get("switcher-results");
  const query = get("switcher-search").value.trim().toLowerCase();
  target.replaceChildren();
  const close = () => get("quick-switcher").close();
  const append = (name, detail, open) => {
    if (target.childElementCount >= 40 || !(name + " " + detail).toLowerCase().includes(query)) return;
    const item = button("", () => { if (!busy) { close(); open(); } }, "switcher-item");
    item.append(element("strong", name), element("small", detail));
    target.append(item);
  };
  for (const [route, [title]] of Object.entries(services)) append("Open " + title, "Navigation", () => goTo(route));
  append("Settings", "Action", () => get("preferences").click());
  append("Toggle focus mode", "Action", () => get("focus-mode").click());
  append("Upload dataset", "Action", () => { goTo("data"); get("file-picker").click(); });
  for (const project of orderedProjects()) {
    const source = project.sourceName || "Add data";
    const connected = dataset && dataset.id === project.sourceId;
    append(project.name, source + (project.sourceId && !connected ? " · Reconnect if unavailable" : ""),
      () => enterProject(project));
    try {
      for (const [index, question] of storedProjectList("querypilot.saved-questions.v1", project).entries()) {
        append(question.name, project.name + " · Saved question", () => {
          if (project.id === currentProject.id) {
            location.hash = "querypilot";
            showService();
            if (savedQuestions[index]) selectSaved(savedQuestions[index]);
          } else enterProject(project, "querypilot", index);
        });
      }
      for (const [index, report] of storedProjectList("querypilot.reportCharts.v1", project).entries()) {
        append(report.title, project.name + " · Report", () => {
          if (project.id === currentProject.id) {
            location.hash = "reports";
            showService();
            focusReport(index);
          } else enterProject(project, "reports", index);
        });
      }
    } catch { /* Project navigation remains available if an item list is unreadable. */ }
  }
  if (!target.children.length) target.append(element("p", "No matching projects, questions, or reports."));
}

function focusReport(index) {
  const card = document.querySelectorAll(".report-charts > article")[index];
  if (!card) return;
  card.tabIndex = -1;
  card.focus();
}

get("open-switcher").addEventListener("click", showQuickSwitcher);
get("switcher-search").addEventListener("input", renderQuickSwitcher);
get("quick-switcher").addEventListener("keydown", event => {
  if (["ArrowDown", "ArrowUp"].includes(event.key)) {
    const items = [...get("switcher-results").querySelectorAll("button")];
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    if (event.key === "ArrowUp" && index <= 0) get("switcher-search").focus();
    else items[Math.min(items.length - 1, index + (event.key === "ArrowUp" ? -1 : 1))]?.focus();
  }
  if (event.key === "Enter" && event.target === get("switcher-search")) {
    event.preventDefault();
    get("switcher-results").querySelector("button")?.click();
  }
});
document.addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p" &&
      !document.querySelector("dialog[open]")) {
    event.preventDefault();
    showQuickSwitcher();
  }
});

// One atomic record per project. Keep the original mapping alongside the CSVs
// so a restored import uses exactly the same table and column names.
function revisionStore(project, change) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("querypilot.recovery", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("sources");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("sources", change ? "readwrite" : "readonly");
      const store = tx.objectStore("sources");
      const request = store.get(project.id);
      let record;
      request.onsuccess = () => {
        record = request.result;
        if (!change) return;
        record = change(record);
        if (record) store.put(record, project.id);
        else store.delete(project.id);
      };
      tx.oncomplete = () => resolve(record);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

function displayRevision(record) {
  get("keep-source").checked = Boolean(record);
  get("undo-source").hidden = !record?.previous;
  get("revision-status").textContent = record?.current
    ? "Saved locally · " + new Date(record.current.time).toLocaleString()
    : record ? "Next upload will be saved locally" : "Temporary uploads";
  if (record?.previous) get("undo-source").textContent = "Restore " + record.previous.name;
  const activity = get("activity-list");
  activity.replaceChildren();
  for (const entry of [record?.current, record?.previous]) {
    if (entry) activity.append(element("p", entry.name + " · " + new Date(entry.time).toLocaleString()));
  }
}

function archiveSource(body, source, project = currentProject) {
  const current = {body, name:source.name, time:Date.now(), id:source.id};
  return revisionStore(project, old => ({version:1, current, previous:old?.current}));
}

get("keep-source").onchange = async event => {
  const input = event.target;
  if (busy || (!input.checked && !confirm("Delete this project’s local upload copies? Saved results will remain."))) {
    input.checked = !input.checked;
    return;
  }
  input.disabled = true;
  try {
    displayRevision(await revisionStore(currentProject, () => input.checked ? {version:1} : null));
  } catch {
    input.checked = !input.checked;
    notify("Local upload storage is unavailable.", true);
  } finally { input.disabled = false; }
};

get("undo-source").onclick = async () => {
  if (busy) return;
  try {
    const record = await revisionStore(currentProject);
    if (record?.previous) await switchDataset("/api/dataset", record.previous.body);
  } catch { notify("Could not open the previous upload.", true); }
};

get("diagnostics").onclick = async () => {
  const desktop = await fetch("/api/desktop").then(json).catch(() => null);
  const summary = {version:desktop?.version || "web", appearance:get("appearance").value,
    scale:devicePixelRatio, viewport:[innerWidth,innerHeight], reducedMotion:!motionPreference.matches,
    indexedDBSupported:typeof indexedDB !== "undefined"};
  const link = element("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(summary, null, 2)], {type:"application/json"}));
  link.download = "querypilot-diagnostics.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

function definitions() {
  return storedProjectList("querypilot.metrics.v1", currentProject);
}
function populateDefinitions() {
  const select = get("metric-library");
  select.replaceChildren(new Option("New calculation", ""), ...definitions().map(item => new Option(item.name, item.name)));
  get("forget-metric").hidden = true;
}
get("metric-library").onchange = event => {
  const item = definitions().find(entry => entry.name === event.target.value);
  get("forget-metric").hidden = !item;
  get("metric-name").value = item?.name || "";
  const metric = item?.metric || {table:dataset.tables[0].name, operation:"count"};
  get("metric-table").value = metric.table;
  get("metric-operation").value = metric.operation;
  refreshMetricFields(true);
  for (const key of ["group","measure","subtract"]) {
    if (metric[key]) get("metric-" + key).value = metric[key];
  }
};
function writeDefinitions(items) {
  try {
    localStorage.setItem(projectKey("querypilot.metrics.v1"), JSON.stringify(items));
    populateDefinitions();
    return true;
  } catch { alert("Could not save metric definitions."); return false; }
}
get("forget-metric").onclick = () => {
  const name = get("metric-library").value;
  if (name && confirm("Remove this metric definition? Pinned reports keep their own calculation."))
    writeDefinitions(definitions().filter(item => item.name !== name));
};
function metricFields() {
  return Object.fromEntries(["table","operation","measure","subtract","group"]
    .map(key => [key,get("metric-" + key).value]));
}
get("save-definition").onclick = () => {
  const name = get("metric-name").value.trim();
  if (!get("metric-form").reportValidity() || !name) return;
  const metric = metricFields();
  if ((metric.operation !== "count" && !metric.measure) || (metric.operation === "difference" && !metric.subtract))
    return alert("Choose numeric fields for this calculation.");
  const items = definitions().filter(item => item.name !== name);
  if (items.length >= 8) return alert("Keep up to eight definitions per project.");
  if (items.length !== definitions().length && !confirm("Update this definition? Existing charts keep their calculation.")) return;
  if (writeDefinitions([...items,{name,metric}])) {
    get("metric-library").value = name;
    get("forget-metric").hidden = false;
  }
};

function renderLineage() {
  get("source-map")?.remove();
  if (!dataset) return;
  const section = element("section", undefined, "source-map");
  section.id = "source-map";
  section.append(element("h2", "Data dependencies"));
  let charts, items;
  try {
    charts = readReportCharts();
    items = definitions();
  } catch { return; }
  for (const table of dataset.tables) {
    const questions = savedQuestions.filter(q => q.references.some(ref => ref[0] === table.name));
    const metrics = items.filter(item => item.metric.table === table.name);
    const pins = charts.filter(chart => chart.metric?.table === table.name);
    const group = element("details");
    const count = questions.length + metrics.length + pins.length;
    group.append(element("summary", table.name + "  ·  " + count + (count === 1 ? " link" : " links")));
    group.open = count > 0 && dataset.tables.length === 1;
    for (const question of questions) group.append(button("Question  →  " + question.name, () => {
      if (busy) return;
      location.hash = "querypilot";
      showService();
      selectSaved(question);
    }, "link-button"));
    for (const item of metrics) group.append(button("Run metric  →  " + item.name, () => {
      if (busy) return;
      location.hash = "querypilot";
      showService();
      ask(item.name, false, null, item.metric);
    }, "link-button"));
    for (const chart of pins) group.append(button("Report  →  " + chart.title, () => {
      location.hash = "reports";
      showService();
      focusReport(charts.indexOf(chart));
    }, "link-button"));
    if (!count) group.append(element("p","No saved dependencies for this table."));
    section.append(group);
  }
  const missing = new Set([...savedQuestions.flatMap(q => q.references.map(ref => ref[0])),
    ...items.map(item => item.metric.table), ...charts.filter(c => c.metric).map(c => c.metric.table)]);
  for (const table of dataset.tables) missing.delete(table.name);
  if (missing.size) section.append(element("p", "Missing tables · " + [...missing].join(", "), "replacement-warning"));
  get("service-content").append(section);
}

function goTo(route) {
  location.hash = route;
  showService();
}

function applyTheme(theme) {
  const dark = theme === "dark" || theme === "graphite" ||
    (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.appearance = dark ? "dark" : "light";
  document.documentElement.dataset.palette = theme;
}

function orderedProjects() {
  return [...projects].sort((a,b) => Number(Boolean(b.favourite)) - Number(Boolean(a.favourite)));
}

function renderFavourites() {
  const rail = get("rail-favourites");
  rail.replaceChildren(...orderedProjects().filter(project => project.favourite).slice(0,5)
    .map(project => button(project.name, () => enterProject(project), "link-button")));
}

get("focus-mode").onclick = event => {
  const enabled = document.body.classList.toggle("focus-mode");
  event.target.setAttribute("aria-pressed", String(enabled));
  event.target.textContent = enabled ? "Exit focus" : "Focus";
};
renderFavourites();

function renderAnswerChecks(final, events) {
  const panel = element("details", undefined, "answer-checks");
  panel.append(element("summary", "Verification and execution trace"));
  panel.append(element("p", "SQL validation: " + final.validation + " · Execution: " + final.execution));
  if (final.result) panel.append(element("p", final.result.rows.length + " rows returned" +
    (final.result.truncated ? " · Results reached the preview limit" : "")));
  const list = element("ol");
  for (const event of events) {
    const item = element("li");
    item.append(element("strong", event.stage + " · " + event.elapsed_ms + " ms"),
      element("p", event.detail));
    if (event.sql) item.append(element("pre", event.sql));
    list.append(item);
  }
  panel.append(list);
  get("answer-checks").append(panel);
}

function renderCanvas(content) {
  const key = projectKey("querypilot.canvas.v1");
  const charts = readReportCharts();
  const chartId = chart => chart.id || JSON.stringify([chart.created,chart.type,chart.source,chart.title]);
  const layout = JSON.parse(localStorage.getItem(key) || "[]");
  const ordered = layout.filter(entry => charts.some(chart => chartId(chart) === entry.id));
  for (const chart of charts) {
    const id = chartId(chart);
    if (!ordered.some(entry => entry.id === id)) ordered.push({id,wide:false});
  }
  const toolbar = element("div", undefined, "report-controls");
  const grid = element("div", undefined, "canvas-grid");
  content.replaceChildren(toolbar,grid);
  if (!ordered.length) grid.append(element("p","Pin a chart in Analytics to start your dashboard."));
  function save(next) {
    localStorage.setItem(key, JSON.stringify(next));
    renderCanvas(content);
  }
  function edit(next) {
    canvasHistory.back.push(ordered);
    if (canvasHistory.back.length > 25) canvasHistory.back.shift();
    canvasHistory.forward.length = 0;
    save(next);
  }
  function history(from,to) {
    if (!from.length) return;
    to.push(ordered);
    save(from.pop());
  }
  const undo = () => history(canvasHistory.back,canvasHistory.forward);
  const redo = () => history(canvasHistory.forward,canvasHistory.back);
  content.onkeydown = event => {
    if (document.body.dataset.service !== "canvas" || !(event.ctrlKey || event.metaKey) ||
      event.target.matches("input,textarea,select,[contenteditable=true]")) return;
    const key = event.key.toLowerCase();
    if (key === "z" || key === "y") {
      event.preventDefault();
      if (key === "y" || event.shiftKey) redo();
      else undo();
    }
  };
  for (const [label,from,to] of [["Undo",canvasHistory.back,canvasHistory.forward],["Redo",canvasHistory.forward,canvasHistory.back]]) {
    const action = button(label, () => history(from,to), "download-button");
    action.disabled = !from.length;
    toolbar.append(action);
  }
  toolbar.append(button("Add chart", () => goTo("analytics"),"primary-button"));
  let draggedIndex;
  function move(from,to) {
    if (from == null || from === to || to < 0 || to >= ordered.length) return;
    const next = [...ordered];
    next.splice(to,0,next.splice(from,1)[0]);
    edit(next);
  }
  for (const [index,entry] of ordered.entries()) {
    const chart = charts.find(item => chartId(item) === entry.id);
    const card = element("article",undefined,entry.wide ? "canvas-wide" : "");
    const handle = element("span","Drag to reorder","canvas-grip");
    handle.draggable = true;
    handle.ondragstart = event => {
      draggedIndex = index;
      event.dataTransfer.setData("text/plain",chart.title);
    };
    handle.ondragend = () => { draggedIndex = undefined; };
    card.ondragover = event => { if (draggedIndex != null) event.preventDefault(); };
    card.ondrop = event => { event.preventDefault(); move(draggedIndex,index); };
    const tools = element("div",undefined,"report-controls");
    const earlier = button("Earlier", () => move(index,index-1),"download-button");
    earlier.disabled = index === 0;
    const later = button("Later", () => move(index,index+1),"download-button");
    later.disabled = index === ordered.length-1;
    tools.append(handle,earlier,later,
      button(entry.wide ? "Half width" : "Full width", () => edit(ordered.map(item =>
        item === entry ? {...entry,wide:!entry.wide} : item)),"download-button"));
    const status = element("p",undefined,"analytics-status");
    card.append(tools);
    if (chart.type === "finding") {
      if (chart.comparison) showComparisonChart(chart,card);
      else card.append(element("h3",chart.title),dataTable(chart.result));
    }
    else showAnalyticsChart(chart,card,status);
    card.append(status);
    grid.append(card);
  }
}

function renderExtraChart(chart, output, status) {
  const box = chart.type === "box";
  const rows = chart.result.rows.filter(row => Number.isFinite(row[box ? 0 : 1]));
  if (!rows.length || (chart.result.truncated && !box)) {
    status.textContent = "Choose a complete numeric series with fewer groups.";
    return false;
  }
  const section = element("section",undefined,"analytics-card");
  section.append(element("h2",chart.title));
  const graph = element("div",undefined,"extra-chart");
  const colors = ["#5965d6","#207d77","#9b4da5","#bc6429","#297eb5","#657530"];
  const values = rows.map(row => row[box ? 0 : 1]);
  const canvas = element("canvas");
  canvas.width = 660;
  canvas.height = box ? 125 : 250;
  canvas.setAttribute("role","img");
  canvas.setAttribute("aria-label",chart.title + " " + chart.type);
  const ctx = canvas.getContext("2d");
  const ink = getComputedStyle(document.body).color;
  ctx.font = "14px system-ui";
  if (box) {
    values.sort((a,b) => a-b);
    const [min,q1,median,q3,max] = [0,.25,.5,.75,1].map(p => {
      const index = (values.length-1)*p, low = Math.floor(index), fraction = index-low;
      return values[low]*(1-fraction)+values[Math.ceil(index)]*fraction;
    });
    const scale = Math.max(...values.map(Math.abs),1);
    const x = value => max === min ? 330 : 30 + 600*(value/scale-min/scale)/(max/scale-min/scale);
    ctx.fillStyle = colors[0];
    ctx.fillRect(x(min),48,Math.max(1,x(max)-x(min)),2);
    ctx.fillRect(x(q1),28,Math.max(2,x(q3)-x(q1)),42);
    ctx.fillStyle = ink;
    ctx.fillRect(x(median),22,2,54);
    ctx.fillText("Min " + formatter.format(min),24,105);
    ctx.fillText("Median " + formatter.format(median),235,105);
    ctx.fillText("Max " + formatter.format(max),448,105);
    status.textContent = chart.result.truncated ? "Box plot uses the returned preview rows." : values.length + " numeric rows.";
  } else if (["donut","treemap"].includes(chart.type)) {
    const total = values.reduce((sum,value) => sum+value,0);
    if (values.some(value => value < 0) || !Number.isFinite(total) || total <= 0 || values.length > 24) {
      status.textContent = "Choose up to 24 groups with nonnegative values and a positive total.";
      return false;
    }
    let offset = 0;
    values.forEach((value,index) => {
      const fraction = value/total;
      ctx.fillStyle = colors[index%colors.length];
      if (chart.type === "donut") {
        ctx.beginPath();
        ctx.moveTo(330,125);
        ctx.arc(330,125,112,offset*Math.PI*2,(offset+fraction)*Math.PI*2);
        ctx.closePath();
        ctx.fill();
      } else ctx.fillRect(offset*660,25,fraction*660,200);
      offset += fraction;
    });
    if (chart.type === "donut") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.beginPath();
      ctx.arc(330,125,62,0,Math.PI*2);
      ctx.fill();
    }
    const legend = element("ul",undefined,"chart-legend");
    rows.forEach(([label,value],index) => {
      const item = element("li",String(label ?? "Missing") + " · " + formatter.format(value));
      item.style.borderColor = colors[index%colors.length];
      legend.append(item);
    });
    graph.append(legend);
  } else {
    if (values.length > 30) {
      status.textContent = "Choose a breakdown with 30 groups or fewer.";
      return false;
    }
    const waterfall = chart.type === "waterfall";
    let running = 0;
    const segments = values.map(value => {
      const start = waterfall ? running : 0;
      running = start + value;
      return [start,running];
    });
    if (!segments.flat().every(Number.isFinite)) {
      status.textContent = "Values exceed the supported chart range.";
      return false;
    }
    const min = Math.min(0,...segments.flat()), max = Math.max(0,...segments.flat());
    const scale = Math.max(Math.abs(min),Math.abs(max),1);
    const span = max/scale-min/scale || 1;
    const y = value => 210 - 185*(value/scale-min/scale)/span;
    segments.forEach(([start,end],index) => {
      const width = 620/segments.length;
      const x = 20+index*width;
      ctx.fillStyle = values[index] < 0 ? colors[3] : colors[0];
      if (!waterfall) ctx.globalAlpha = .22 + .78*Math.abs(values[index])/scale;
      ctx.fillRect(x,waterfall ? Math.min(y(start),y(end)) : 60,width-3,waterfall ? Math.max(1,Math.abs(y(start)-y(end))) : 120);
      ctx.globalAlpha = 1;
      ctx.fillStyle = ink;
      ctx.fillText(String(index+1),x,234,width-3);
    });
  }
  if (!box) status.textContent = rows.length + " numeric groups shown.";
  graph.prepend(canvas);
  const evidence = element("details");
  const table = element("div",undefined,"table-wrap");
  table.append(dataTable({...chart.result,columns:["#",...chart.result.columns],rows:rows.map((row,index) => [index+1,...row])}));
  evidence.append(element("summary","View chart data"),table);
  section.append(graph,evidence);
  output.append(section);
  return true;
}

function renderScenarios(content, scenario = [500,1000,10,-5]) {
  const form = element("form",undefined,"scenario-lab");
  const output = element("output");
  const comparison = element("section",undefined,"analytics-card");
  const inputs = [];
  const sliders = [];
  for (const [i,name] of ["Unit price","Units sold","Price change (%)","Volume change (%)",
    "Alternative price change (%)","Alternative volume change (%)"].entries()) {
    const label = element("label",name);
    const input = element("input");
    input.type = "number";
    input.step = "any";
    input.min = i < 2 ? "0" : "-100";
    input.max = "1000000000";
    input.value = scenario[i] ?? 0;
    input.required = true;
    label.append(input);
    form.append(label);
    inputs.push(input);
    if (i >= 2) {
      const slider = element("input");
      slider.type = "range";
      slider.min = "-100";
      slider.max = "100";
      slider.step = "1";
      slider.setAttribute("aria-label",name + " slider");
      slider.oninput = () => { input.value = slider.value; };
      label.append(slider);
      sliders.push(slider);
    }
  }
  const update = () => {
    if (inputs.some(input => !input.validity.valid)) {
      output.textContent = "Enter valid inputs. Changes can decrease by up to 100%.";
      comparison.replaceChildren();
      return;
    }
    const [price,units,priceChange,volumeChange,altPrice,altVolume] = inputs.map(input => input.valueAsNumber);
    sliders.forEach((slider,index) => {
      const value = inputs[index+2].valueAsNumber;
      slider.max = String(Math.max(100,Math.ceil(value)));
      slider.value = String(value);
    });
    const before = price*units;
    const after = before*(1+priceChange/100)*(1+volumeChange/100);
    const alternative = before*(1+altPrice/100)*(1+altVolume/100);
    output.textContent = [`Current revenue ${formatter.format(before)}`, `Simulated revenue ${formatter.format(after)}`,
      `Change ${formatter.format(after-before)}`].join(" · ");
    const table = {columns:["Scenario","Revenue","Change from baseline"],
      rows:[["Baseline",before,0],["Scenario A",after,after-before],["Scenario B",alternative,alternative-before]]};
    const wrap = element("div",undefined,"table-wrap");
    wrap.append(dataTable(table));
    comparison.replaceChildren(wrap);
    const status = element("p",undefined,"analytics-status");
    renderAnalytics({columns:["Scenario","Revenue"],rows:table.rows.map(row => row.slice(0,2))},
      "Revenue comparison",comparison,status);
    comparison.append(status);
  };
  form.oninput = update;
  form.onsubmit = event => event.preventDefault();
  content.replaceChildren(form,output,comparison);
  if (dataset) mountScenarioSource(content,inputs,update);
  update();
}

function mountScenarioSource(content,inputs,update) {
  const source = dataset;
  const panel = element("details",undefined,"workflow-form scenario-source");
  const fields = element("div",undefined,"workflow-fields");
  const table = element("select"), revenues = element("select"), units = element("select");
  table.append(...source.tables.map(item => new Option(item.name)));
  const status = element("p",undefined,"analytics-status");
  status.setAttribute("role","status");
  const fieldsForTable = () => {
    const columns = source.tables.find(item => item.name === table.value)?.columns || [];
    const numeric = columns.filter(item => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(item.type));
    revenues.replaceChildren(...numeric.map(item => new Option(item.name)));
    units.replaceChildren(new Option("Each row counts as one unit",""),...numeric.map(item => new Option(item.name)));
  };
  table.onchange = fieldsForTable;
  fieldsForTable();
  for (const [name,control] of [["Source table",table],["Revenue column",revenues],["Units column",units]]) {
    const label = element("label",name);
    label.append(control);
    fields.append(label);
  }
  const load = button("Load baseline from data",async () => {
    if (busy || dataset?.id !== source.id || !revenues.value) return;
    const selected = [table.value,revenues.value,units.value];
    const [name,revenueField,unitField] = selected;
    if (revenueField === unitField) {
      status.textContent = "Choose different revenue and units columns.";
      return;
    }
    setBusy(true);
    for (const control of [table,revenues,units,load]) control.disabled = true;
    status.textContent = "Calculating baseline locally…";
    try {
      const aggregate = async measure => {
        const metric = {table:name,operation:measure ? "sum" : "count",measure,group:""};
        const final = (await fetchRun({question:"Calculate scenario baseline",mode:"offline",metric})).at(-1);
        if (final?.status !== "completed") throw new Error(final?.detail || "The baseline query failed.");
        return final.result.rows[0]?.[0];
      };
      const revenue = await aggregate(revenueField);
      const count = await aggregate(unitField);
      if (!Number.isFinite(revenue) || !Number.isFinite(count) || revenue < 0 || count <= 0) {
        throw new Error("A baseline needs a nonnegative revenue total and positive units.");
      }
      inputs[0].value = revenue/count;
      inputs[1].value = count;
      update();
      status.textContent = source.name + " · " + name + " · unit price = total revenue ÷ " +
        (unitField ? "total " + unitField : "row count") + ".";
    } catch (error) { status.textContent = error.message; }
    finally {
      for (const control of [table,revenues,units,load]) control.disabled = false;
      setBusy(false);
    }
  },"download-button");
  panel.append(element("summary","Use the active dataset"),fields,load,status);
  content.prepend(panel);
}

function renderWorkflows(content, executeSaved = false) {
  content.replaceChildren();
  mountCsvReportCommand(content);
  mountWorkflowBuilder(content);
  if (!dataset) {
    content.append(button("Open Data to connect a dataset", () => goTo("data"),"primary-button"));
    return;
  }
  const source = dataset;
  const key = projectKey("querypilot.workflow.v1");
  const saved = JSON.parse(localStorage.getItem(key) || "null");
  const form = element("form",undefined,"workflow-form");
  const selectors = element("div",undefined,"workflow-fields");
  const table = element("select"), measure = element("select"), group = element("select");
  table.replaceChildren(...source.tables.map(item => new Option(item.name)));
  function fields() {
    const columns = source.tables.find(item => item.name === table.value).columns;
    measure.replaceChildren(new Option("Count rows",""), ...columns
      .filter(c => /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(c.type)).map(c => new Option("Sum " + c.name,c.name)));
    group.replaceChildren(new Option("No breakdown",""), ...columns.map(c => new Option(c.name)));
  }
  table.onchange = fields;
  fields();
  if (saved && source.tables.some(item => item.name === saved.table)) {
    table.value = saved.table;
    fields();
    measure.value = saved.measure;
    group.value = saved.group;
  }
  for (const [name,input] of [["Table",table],["Metric",measure],["Breakdown",group]]) {
    const label = element("label",name);
    label.append(input);
    selectors.append(label);
  }
  const steps = element("ol",undefined,"workflow-steps");
  const definitions = [["Profile","Check missing values"],["Validate and run","Calculate a read-only metric"],["Review","Inspect unusual groups and draft a report"]];
  const nodes = definitions.map(([label,detail]) => {
    const node = element("li");
    node.append(element("strong", label),element("small",detail));
    steps.append(node);
    return node;
  });
  const run = element("button","Run analyst","primary-button");
  const suggestion = button("Suggest a breakdown", () => {
    if (busy) return;
    const schema = source.tables.find(item => item.name === table.value);
    const category = schema.columns.find(c => /TEXT|CHAR|CLOB/i.test(c.type));
    group.value = category?.name || "";
  },"download-button");
  const definition = () => ({table:table.value,group:group.value || "",measure:measure.value || "",
    operation:measure.value ? "sum" : "count"});
  const outcome = element("div",undefined,"workflow-output");
  outcome.setAttribute("aria-live","polite");
  form.append(selectors,steps,run,suggestion,button("Save workflow", () => {
    if (busy) return;
    localStorage.setItem(key, JSON.stringify(definition()));
    outcome.textContent = "Workflow saved to this project.";
  },"download-button"));
  content.append(form,outcome);
  const executeWorkflow = async () => {
    if (busy || dataset?.id !== source.id) return;
    const metric = definition();
    const title = measure.selectedOptions[0]?.text || "Count rows";
    setBusy(true);
    run.disabled = true;
    for (const input of [table,group,measure]) input.disabled = true;
    nodes.forEach(node => delete node.dataset.state);
    outcome.replaceChildren();
    try {
      nodes[0].dataset.state = "running";
      const profile = await json(await fetch("/api/health?" + new URLSearchParams({dataset:source.id,table:metric.table})));
      nodes[0].dataset.state = "done";
      nodes[1].dataset.state = "running";
      const events = await fetchRun({question:title, mode:"offline",metric}, updates => {
        nodes[1].querySelector("small").textContent = updates.at(-1)?.detail || "Running…";
      });
      const final = events.at(-1);
      if (final?.status !== "completed") throw new Error(final?.detail || "No result returned.");
      nodes[1].dataset.state = "done";
      nodes[2].dataset.state = "done";
      const missing = profile.columns.filter(c => c.missing > 0).sort((a,b) => b.missing-a.missing);
      const fact = metric.group ? final.result.rows.length + " groups returned." :
        title + " = " + (final.result.rows[0]?.[0] ?? "no value") + ".";
      const summary = profile.row_count + " source rows. " + fact + " " +
        (missing.length ? missing.length + " fields contain missing values." : "No missing values detected.") +
        (final.result.truncated ? " Results are limited to the preview." : "");
      outcome.append(element("h2","Analysis summary"),element("p",summary));
      const quality = element("div",undefined,"table-wrap");
      quality.append(dataTable({columns:["Field","Missing","Percent"],rows:missing.slice(0,10)
        .map(c => [c.name,c.missing,(100*c.missing/profile.row_count).toFixed(1) + "%"])}));
      if (missing.length) outcome.append(quality);
      const chart = {type:metric.group ? "bar" : "finding", title:metric.group ? title + " by " + metric.group : title,
        source:source.name,result:final.result,sql:final.sql,note:summary,metric};
      const status = element("p",undefined,"analytics-status");
      if (metric.group) showAnalyticsChart(chart,outcome,status);
      outcome.append(button("Approve and pin report", () => pinAnalyticsChart(chart,status),"primary-button"),status);
      renderWorkflowOutliers(outcome,source,metric,final.result);
      const evidence = element("details");
      evidence.append(element("summary","Execution trace"),element("pre",final.sql));
      for (const step of events) evidence.append(element("p",step.stage + " · " + step.elapsed_ms + " ms · " + step.detail));
      outcome.append(evidence);
    } catch (error) {
      nodes.find(node => node.dataset.state === "running")?.setAttribute("data-state","failed");
      outcome.append(element("p",error.message,"replacement-warning"));
      if (executeSaved) throw error;
    } finally {
      setBusy(false);
      run.disabled = false;
      for (const input of [table,group,measure]) input.disabled = false;
    }
  };
  form.onsubmit = event => { event.preventDefault(); executeWorkflow(); };
  if (executeSaved) return executeWorkflow();
}

function renderWorkflowOutliers(container,source,metric,result) {
  if (!metric.group || result.truncated) return;
  const rows = result.rows.filter(([,value]) => Number.isFinite(value));
  if (rows.length < 5) return;
  const median = numbers => {
    const ordered = [...numbers].sort((a,b) => a-b);
    return (ordered[Math.floor((ordered.length-1)/2)] + ordered[Math.floor(ordered.length/2)])/2;
  };
  const center = median(rows.map(([,value]) => value));
  const mad = median(rows.map(([,value]) => Math.abs(value-center)));
  const flags = mad > 0 && Number.isFinite(mad)
    ? rows.filter(([,value]) => Math.abs(value-center)/mad > 3.5/.67449) : [];
  const details = element("details");
  details.append(element("summary", "Unusual groups · " + flags.length),
    element("p", mad ? "Flagged when the absolute modified z-score exceeds 3.5. Groups can differ because they contain different numbers of source rows."
      : "The median absolute deviation is zero. Choose another breakdown to score unusual groups."));
  const evidence = element("div",undefined,"table-wrap");
  for (const [label,value] of flags.slice(0,10)) details.append(button(
    (label ?? "Missing") + " · " + formatter.format(value), async () => {
      try {
        const rows = await json(await post("/api/analytics-rows", {dataset:source.id,table:metric.table,
          fields:[metric.group],matches:[label]}));
        evidence.replaceChildren(element("p",String(label ?? "Missing") + (rows.truncated ? " · Limited preview" : "")),dataTable(rows));
      } catch (error) { evidence.textContent = error.message; }
    },"download-button"));
  details.append(evidence);
  container.append(details);
}

get("edit-sql").onclick = () => {
  if (busy || !dataset) return;
  get("sql-editor-input").value = activeEvents.at(-1)?.sql || openedQuestion?.sql || "";
  get("sql-editor-output").replaceChildren();
  get("sql-editor").showModal();
};
get("sql-editor-form").onsubmit = async event => {
  event.preventDefault();
  if (busy || !dataset) return;
  const editor = get("sql-editor-input");
  const output = get("sql-editor-output");
  const run = event.submitter;
  setBusy(true);
  run.disabled = editor.disabled = true;
  output.textContent = "Validating query…";
  try {
    const data = await json(await post("/api/sql-preview", {dataset:dataset.id,sql:editor.value}));
    const table = element("div",undefined,"table-wrap");
    table.append(dataTable(data.result));
    const sources = [...new Set(data.references.map(([source]) => source))];
    output.replaceChildren(element("p","Validated read-only result · " + data.result.rows.length +
      (data.result.truncated ? " rows shown · preview limit reached" : " rows") +
      (sources.length ? " · Sources " + sources.join(", ") : "")),table);
  } catch (error) { output.textContent = error.message; }
  finally {
    run.disabled = editor.disabled = false;
    setBusy(false);
  }
};

function showCsvReportDraft(container) {
  const key = projectKey("querypilot.csvReportDraft.v1");
  const draft = JSON.parse(localStorage.getItem(key) || "null");
  if (!draft) return;
  const panel = element("details", undefined, "csv-report-draft");
  const status = element("p",undefined,"analytics-status");
  const table = element("div",undefined,"table-wrap");
  table.append(dataTable(draft.result));
  panel.append(element("summary","CSV report draft · " + draft.title),
    element("p",draft.source),element("p",draft.note),table,
    button("Pin draft to Reports", () => {
      pinAnalyticsChart(draft,status);
      if (status.textContent === "Chart snapshot pinned to Reports.") {
        localStorage.removeItem(key);
        renderReportCharts(container.parentElement);
        container.remove();
      }
    },"download-button"), status);
  showComparisonChart(draft, panel);
  container.append(panel);
}

function mountCsvReportCommand(container) {
  const form = element("form",undefined,"workflow-form csv-command");
  const fields = element("div",undefined,"workflow-fields");
  const current = element("input");
  const baseline = element("input");
  for (const input of [current,baseline]) {
    input.type = "file";
    input.accept = ".csv";
  }
  current.required = true;
  const question = element("input");
  question.required = true;
  question.maxLength = 600;
  question.placeholder = "Count rows in report_data";
  const planner = element("select");
  planner.append(new Option("Offline","offline"),new Option("Ollama (local)","ollama"));
  const geminiChoice = new Option("Gemini","gemini");
  geminiChoice.disabled = true;
  planner.append(geminiChoice);
  fetch("/api/commands").then(json).then(info => {
    geminiChoice.disabled = !info.gemini;
    if (info.gemini && mode.value === "gemini") planner.value = "gemini";
  }).catch(() => {});
  for (const [name,control] of [["Current CSV",current],["Earlier CSV (optional)",baseline],
    ["Analysis question",question],["Planner",planner]]) {
    const label = element("label",name);
    label.append(control);
    fields.append(label);
  }
  const submit = element("button","Create report draft","primary-button");
  const result = element("div",undefined,"workflow-output");
  result.setAttribute("aria-live","polite");
  form.append(element("h2","CSV to report"),element("p","Analyze temporary copies and save a draft in Reports. Your active dataset stays as it is."),
    fields,submit,result);
  container.append(form);
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const input = current.files[0], earlier = baseline.files[0];
    if (input.size + (earlier?.size || 0) > 12 * 1024 * 1024) {
      result.textContent = "The CSV files must total 12 MB or less.";
      return;
    }
    const key = projectKey("querypilot.csvReportDraft.v1");
    if (localStorage.getItem(key) && !confirm("Replace the unsaved CSV report draft?")) return;
    const selectedPlanner = planner.value;
    const prompt = question.value.trim();
    const encode = async file => ({name:file.name,data:base64(new Uint8Array(await file.arrayBuffer()))});
    setBusy(true);
    submit.disabled = true;
    result.textContent = "Staging and analyzing CSV data…";
    try {
      const payload = {command:"csv_to_report",question:prompt,planner:selectedPlanner,current:await encode(input)};
      if (earlier) payload.baseline = await encode(earlier);
      const response = await json(await post("/api/commands",payload));
      result.replaceChildren(element("p",response.detail));
      for (const warning of response.warnings) result.append(element("p",warning,"replacement-warning"));
      const trace = element("details");
      trace.append(element("summary","Command steps"));
      for (const step of response.trace) trace.append(element("p",step.stage + " · " + step.detail));
      result.append(trace);
      if (!response.draft) {
        for (const option of response.options) result.append(button(option, () => {
          question.value = option;
          question.focus();
        },"download-button"));
        return;
      }
      const draft = response.draft;
      if (response.baseline) {
        try {
          const rows = comparePeriods(response.baseline.result,draft.result);
          draft.note = "Compared " + response.baseline.source + " with " + draft.source + " using the same SQL.";
          draft.result = {columns:["Group or metric","Earlier","Current","Change","Change (%)","Status"],rows};
        } catch (error) { throw new Error("Could not compare these results. " + error.message); }
      }
      localStorage.setItem(key,JSON.stringify(draft));
      result.append(button("Open draft in Reports", () => goTo("reports"),"download-button"));
    } catch (error) {
      result.append(element("p",error.message,"replacement-warning"));
    } finally {
      submit.disabled = false;
      setBusy(false);
    }
  };
}

function showComparisonChart(report, container) {
  if (report.comparison !== true) return;
  const rows = report.result.rows.map(row => [row[0], row[3]])
    .filter(([,delta]) => Number.isFinite(delta) && delta !== 0);
  if (!rows.length) return;
  const status = element("p", undefined, "analytics-status");
  renderAnalytics({columns:["Group","Change"],rows}, "Largest changes", container, status);
  container.append(status);
}

async function runAgentCommand(payload, signal, onProgress) {
  const response = await fetch("/api/commands", {method:"POST", signal,
    headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)});
  if (!payload.stream || !response.ok) return json(response);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.kind === "progress") onProgress(event);
        if (event.kind === "error") throw new Error(event.detail);
        if (event.kind === "result") return event.result;
      }
    }
    throw new Error("The comparison ended before reporting a result.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function mountAgentPanel(container) {
  mountWorkspaceAgent(container);
  mountAgentHistory(container);
  const form = element("form",undefined,"workflow-form agent-panel");
  const inputs = element("div",undefined,"workflow-fields");
  const earlier = element("input"), current = element("input");
  for (const picker of [earlier,current]) {
    picker.type = "file";
    picker.accept = ".csv";
  }
  const question = element("textarea");
  question.rows = 2;
  question.maxLength = 600;
  question.placeholder = "Compare total revenue by region";
  question.required = true;
  const planner = element("select");
  planner.append(new Option("Offline","offline"),new Option("Ollama (local)","ollama"));
  const gemini = new Option("Gemini (free project)","gemini");
  gemini.disabled = true;
  planner.append(gemini);
  fetch("/api/commands").then(json).then(info => {
    gemini.disabled = !info.gemini;
    if (!running && (mode.value === "ollama" || (mode.value === "gemini" && info.gemini))) planner.value = mode.value;
  }).catch(() => {});
  for (const [label,control] of [["Earlier CSV",earlier],["Current CSV",current],
    ["Question",question],["Planner",planner]]) {
    const field = element("label",label);
    field.append(control);
    inputs.append(field);
  }
  const status = element("p",undefined,"analytics-status");
  status.setAttribute("role","status");
  const activity = element("ol",undefined,"workflow-steps");
  activity.setAttribute("aria-label","Comparison progress");
  const review = element("section",undefined,"agent-review");
  review.hidden = true;
  const results = element("section",undefined,"workflow-output");
  const prepare = element("button","Prepare plan","primary-button");
  const cancel = button("Cancel", () => {
    controller?.abort();
    pending = null;
    review.hidden = true;
    status.textContent = "Cancelled. No report draft was saved.";
    cancel.hidden = true;
  },"download-button");
  cancel.hidden = true;
  const demo = button("Use demo CSVs", () => {
    earlier.value = "";
    current.value = "";
    demoFiles = [
      new File(["region,revenue\nNorth,1400\nSouth,950\nEast,1200\nWest,780\n"],"retail-last-week.csv",{type:"text/csv"}),
      new File(["region,revenue\nNorth,1720\nSouth,830\nEast,1210\nWest,1090\n"],"retail-this-week.csv",{type:"text/csv"}),
    ];
    recipePicker.value = "";
    question.readOnly = false;
    question.value = "Compare total revenue by region";
    invalidate();
    status.textContent = "Demo selected · retail-last-week.csv and retail-this-week.csv.";
  },"download-button");
  const recipeKey = projectKey("querypilot.comparisonRecipes.v1");
  const recipes = () => JSON.parse(localStorage.getItem(recipeKey) || "[]");
  const recipePicker = element("select");
  function listRecipes() {
    recipePicker.replaceChildren(new Option("New comparison",""),...recipes().map(item => new Option(item.name,item.id)));
  }
  listRecipes();
  const recipeLabel = element("label","Comparison recipe");
  recipeLabel.append(recipePicker);
  inputs.prepend(recipeLabel);
  recipePicker.addEventListener("change", () => {
    const choice = recipes().find(item => item.id === recipePicker.value);
    question.readOnly = Boolean(choice);
    if (choice) question.value = choice.question;
  });
  const trim = element("input");
  trim.type = "checkbox";
  const trimLabel = element("label");
  trimLabel.append(trim,"Trim whitespace in temporary CSV copies");
  inputs.append(trimLabel);
  recipePicker.addEventListener("change", () => {
    trim.checked = recipes().find(item => item.id === recipePicker.value)?.trim === true;
  });
  let demoFiles, pending, controller, running = false;
  function invalidate() {
    pending = null;
    review.hidden = true;
    cancel.hidden = !running;
    activity.replaceChildren();
    results.replaceChildren();
    status.textContent = "";
  }
  inputs.addEventListener("input", event => {
    if (event.target === earlier || event.target === current) demoFiles = null;
    invalidate();
    if (demoFiles) status.textContent = "Demo CSVs selected. Choose your own files to replace the demo inputs.";
  });
  const track = (title, detail, state) => {
    const node = element("li");
    node.dataset.state = state;
    node.append(element("strong",title),element("small",detail));
    activity.append(node);
    return node;
  };
  function begin() {
    running = true;
    controller = new AbortController();
    for (const control of [earlier,current,question,planner,recipePicker,trim,demo,prepare]) control.disabled = true;
    cancel.hidden = false;
    setBusy(true);
    return controller.signal;
  }
  function finish() {
    for (const control of [earlier,current,question,planner,recipePicker,trim,demo,prepare]) control.disabled = false;
    cancel.hidden = !pending;
    running = false;
    controller = null;
    setBusy(false);
  }
  function failure(error, step) {
    if (step) step.dataset.state = "failed";
    status.textContent = error.name === "AbortError" ? "Cancelled. No report draft was saved." : error.message;
  }
  async function executeReviewed() {
    if (busy || !pending) return;
    const draftKey = projectKey("querypilot.csvReportDraft.v1");
    const publishing = pending.destination.checked;
    const previousDraft = localStorage.getItem(draftKey);
    if (!publishing && previousDraft !== pending.previousDraft) {
      status.textContent = "The draft changed after review. Prepare a new plan.";
      return;
    }
    if (publishing && readReportCharts().length >= 8) {
      status.textContent = "Reports is full. Remove an item or save as a draft.";
      return;
    }
    const {files,plan} = pending;
    let action;
    try {
      action = recordAgentAction("CSV comparison", plan.planner, comparisonChanges(plan, publishing, previousDraft));
    } catch {
      status.textContent = "Local activity storage is unavailable. No action was run.";
      return;
    }
    pending = null;
    review.hidden = true;
    let step;
    const signal = begin();
    status.textContent = "Running the approved comparison.";
    try {
      const result = await runAgentCommand({command:"run_csv_comparison", plan_id:plan.plan_id,
        stream:true,...files}, signal, event => {
        if (step) step.dataset.state = "done";
        const titles = {stage:"Stage files",validate:"Validate calculation",execute:"Run comparison",prepare:"Prepare draft"};
        step = track(titles[event.stage] || event.stage,event.detail,"running");
      });
      if (signal.aborted) throw new DOMException("Cancelled","AbortError");
      const rows = comparePeriods(result.baseline,result.current);
      const draft = {type:"finding", comparison:true, title:result.question.slice(0,140),
        source:result.sources.join(" → "), sql:result.sql,
        note:"The same calculation was run on both CSVs. Added and removed groups have no numeric change.",
        result:{columns:["Group or metric","Earlier","Current","Change","Change (%)","Status"],rows}};
      if (publishing) {
        const charts = readReportCharts();
        if (charts.length >= 8) throw new Error("Reports filled up during the run. No item was replaced.");
        appendAgentChart(action,draft);
      } else {
        if (localStorage.getItem(draftKey) !== previousDraft) {
          throw new Error("The report draft changed during the run. Review a new plan before replacing it.");
        }
        const after = JSON.stringify(draft);
        commitAgentPatch(action,{kind:"draft",before:previousDraft,after},after);
      }
      if (step) step.dataset.state = "done";
      status.textContent = publishing ? "Chart added to Canvas and Reports." :
        "Draft saved. Your active dataset and source CSVs are unchanged.";
      const table = element("div",undefined,"table-wrap");
      table.append(dataTable(draft.result));
      results.replaceChildren(button(publishing ? "Open Canvas" : "Open draft in Reports",
        () => goTo(publishing ? "canvas" : "reports"),"primary-button"),table);
      if (publishing) results.prepend(button("Open Reports", () => goTo("reports"),"download-button"));
      results.prepend(button("Save as recipe", () => {
        const name = prompt("Name this comparison recipe",plan.question.slice(0,70))?.trim().slice(0,70);
        if (!name) return;
        try {
          const existing = recipes();
          const previous = existing.find(item => item.name.toLowerCase() === name.toLowerCase());
          if (previous && !confirm("Replace the recipe “" + previous.name + "”?")) return;
          if (!previous && existing.length >= 20) throw new Error("This project already holds 20 comparison recipes.");
          localStorage.setItem(recipeKey,JSON.stringify([...existing.filter(item => item !== previous),
            {id:previous?.id || crypto.randomUUID(),name,question:plan.question,metric:plan.metric,
              publish:publishing,trim:plan.trim,planner:plan.planner === "recipe" ? plan.originalPlanner : plan.planner}]));
          listRecipes();
          status.textContent = "Recipe saved. Select it to reuse this calculation with new CSVs.";
        } catch (error) { status.textContent = error.message; }
      },"download-button"));
      showComparisonChart(draft,results);
      for (const warning of result.warnings) results.append(element("p",warning,"replacement-warning"));
    } catch (error) {
      try { updateAgentAction(action,error.name === "AbortError" ? "Cancelled" : "Failed",error.message); } catch {}
      failure(error,step);
    } finally { finish(); }
  }
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    invalidate();
    const [first,second] = demoFiles || [earlier.files[0],current.files[0]];
    if (!first || !second) {
      status.textContent = "Choose an earlier and current CSV, or use the demo CSVs.";
      return;
    }
    if (first.size + second.size > 12 * 1024 * 1024) {
      status.textContent = "The two CSVs must total 12 MB or less.";
      return;
    }
    const signal = begin();
    const selectedRecipe = recipes().find(item => item.id === recipePicker.value);
    const selected = planner.value;
    const prompt = question.value.trim();
    const step = track("Prepare plan","Checking the shared CSV fields and selecting a calculation.","running");
    const encode = async file => ({name:file.name,data:base64(new Uint8Array(await file.arrayBuffer()))});
    try {
      const files = {baseline:await encode(first),current:await encode(second)};
      const plan = await runAgentCommand({command:"plan_csv_comparison",
        question:prompt,planner:selected,trim:trim.checked,...files,
        ...(selectedRecipe ? {recipe:selectedRecipe.metric} : {})},signal);
      if (signal.aborted) return;
      step.dataset.state = "done";
      if (plan.status !== "review") {
        status.textContent = plan.detail;
        if (plan.columns.length) {
          results.append(element("p","Shared fields · " + plan.columns.map(column => column.name).join(", ")));
        }
        return;
      }
      const destination = element("input");
      destination.type = "checkbox";
      destination.checked = selectedRecipe?.publish ?? /\b(canvas|reports|dashboard|publish|pin)\b/i.test(prompt);
      if (selectedRecipe) plan.originalPlanner = selectedRecipe.planner;
      const destinationLabel = element("label");
      destinationLabel.append(destination," Add a new chart to Canvas and Reports. Leave unchecked to save a draft.");
      const previousDraft = localStorage.getItem(projectKey("querypilot.csvReportDraft.v1"));
      pending = {files,plan,destination,previousDraft};
      const changes = element("div");
      const refreshChanges = () => changes.replaceChildren(
        agentChangeList(comparisonChanges(plan,destination.checked,previousDraft)));
      destination.addEventListener("change",refreshChanges);
      refreshChanges();
      const calculation = plan.metric.operation === "count" ? "Count rows" :
        (plan.metric.operation === "sum" ? "Sum " : "Average ") + plan.metric.measure;
      const grouping = plan.metric.group ? " by " + plan.metric.group : "";
      review.replaceChildren(element("h2","Review plan"),element("p",calculation + grouping),
        element("p",plan.files.join(" → ")),
        element("p","Run this calculation on both CSVs and chart the largest changes."),
        destinationLabel,changes,
        button("Approve and run",executeReviewed,"primary-button"));
      review.hidden = false;
      status.textContent = (plan.detail ? plan.detail + " " : "") +
        "Plan prepared with " + (plan.planner === "offline" ? "Offline rules" : plan.planner === "gemini" ? "Gemini" : plan.planner === "recipe" ? "the saved recipe" : "Ollama") + ".";
    } catch (error) {
      failure(error,step);
    } finally { finish(); }
  };
  form.append(element("h2","Compare two CSVs"),inputs,demo,prepare,cancel,status,activity,review);
  container.append(form,results);
}

function prepareWorkspaceAction(plan, provider) {
  const args = plan.args;
  const target = typeof args.target === "string" ? args.target.trim() : "";
  const requireData = () => {
    if (!dataset) throw new Error("Connect a dataset first.");
  };
  const tableNamed = name => {
    requireData();
    const table = dataset.tables.find(item => item.name === name);
    if (!table) throw new Error("The named table is unavailable.");
    return table;
  };
  const exactlyOne = (items, name) => {
    const matches = items.filter(item => item.name === name);
    if (matches.length !== 1) throw new Error("Choose a name that uniquely identifies an item.");
    return matches[0];
  };
  switch (plan.action) {
    case "open_project": {
      const project = exactlyOne(projects,target);
      return ["Open “" + project.name + "”. This may switch the active dataset.", () => enterProject(project)];
    }
    case "create_project":
      if (!target || target.length > 70 || projects.some(item => item.name.toLowerCase() === target.toLowerCase())) {
        throw new Error("Choose a new project name of up to 70 characters.");
      }
      return ["Create and open an empty project named “" + target + "”. Existing projects stay in place.",
        () => enterProject({id:crypto.randomUUID(),name:target,sourceId:null})];
    case "profile_table":
      tableNamed(target);
      return ["Profile “" + target + "” for missing and repeated values.", async () => {
        goTo("data");
        if (!await inspectTable(target,"health")) throw new Error("The table profile could not be completed.");
      }];
    case "run_query":
      requireData();
      if (!target) throw new Error("The plan does not include a data question.");
      return ["Run this read-only question: " + target, async () => {
        goTo("querypilot");
        const final = await ask(target,false,null,null,null,null,provider,true);
        if (final?.status !== "completed") throw new Error(final?.detail || "The question could not run.");
      }];
    case "run_saved_question": {
      requireData();
      const saved = exactlyOne(savedQuestions,target);
      return ["Run saved question “" + target + "” against the active dataset.", async () => {
        goTo("querypilot");
        selectSaved(saved);
        const final = await ask(saved.question,false,saved,null,null,null,null,true);
        if (final?.status !== "completed") throw new Error(final?.detail || "The saved question could not run.");
      }];
    }
    case "run_saved_workflow": {
      requireData();
      const recipe = JSON.parse(localStorage.getItem(projectKey("querypilot.workflow.v1")) || "null");
      if (!recipe) throw new Error("Save an analyst workflow in Workflows first.");
      const source = tableNamed(recipe.table);
      if (!["count","sum"].includes(recipe.operation) || [recipe.group,recipe.measure].some(
        name => name && !source.columns.some(column => column.name === name))) {
        throw new Error("The saved workflow no longer matches the active dataset.");
      }
      return ["Run the saved analyst workflow on “" + recipe.table + "” without saving over it.", () => {
        window.history.replaceState(null,"","#workflows");
        showService();
        return renderWorkflows(get("service-content"),true);
      }];
    }
    case "simulate_revenue": {
      const values = [args.price,args.units,args.price_change,args.volume_change];
      if (values.some((value,i) => !Number.isFinite(value) || value < (i < 2 ? 0 : -100) || value > 1e9)) {
        throw new Error("Supply valid starting price, unit count, and both percentage changes.");
      }
      return ["Simulate " + values[0] + " per unit × " + values[1] + " units with price change " +
        values[2] + "% and volume change " + values[3] + "%.", () => {
        window.history.replaceState(null,"","#scenarios");
        showService();
        renderScenarios(get("service-content"),values);
      }];
    }
    case "create_chart": {
      const table = tableNamed(target);
      const {operation,measure,group,chart,destination} = args;
      if (!["count","sum","average"].includes(operation) ||
          !table.columns.some(col => col.name === group) ||
          (operation !== "count" && !table.columns.some(col => col.name === measure && /INT|REAL|FLOA|DOUB|DEC|NUM/i.test(col.type))) ||
          !["bar","line"].includes(chart) || !["preview","publish"].includes(destination)) {
        throw new Error("Choose a valid grouping, numeric measure, chart type, and destination.");
      }
      const title = (operation === "count" ? "Count rows" : operation + " " + measure) + " by " + group;
      const publish = destination === "publish";
      return ["Build " + title + " from “" + table.name + "” as a " + chart +
        (publish ? " chart and add a new item to Canvas and Reports." : " chart preview."), async action => {
        if (publish && readReportCharts().length >= 8) throw new Error("Reports is full. No existing chart was changed.");
        setBusy(true);
        try {
          const metric = {table:table.name,operation,measure:operation === "count" ? "" : measure,group};
          const result = (await fetchRun({question:title, mode:"offline",metric})).at(-1);
          if (result.status !== "completed") throw new Error(result.detail);
          const item = {type:chart,title,source:dataset.name,result:result.result,sql:result.sql,metric};
          goTo("analytics");
          const panel = get("analytics-result");
          const status = get("analytics-status");
          if (!showAnalyticsChart(item,panel,status)) throw new Error(status.textContent || "The results cannot be charted.");
          if (publish) {
            appendAgentChart(action,item);
            status.textContent = "Chart added to Canvas and Reports.";
          }
        } finally { setBusy(false); }
      }];
    }
    default:
      throw new Error("That workspace action is unavailable.");
  }
}

function mountWorkspaceAgent(container) {
  const form = element("form",undefined,"workflow-form agent-panel");
  const fields = element("div",undefined,"workflow-fields");
  const prompt = element("textarea");
  prompt.required = true;
  prompt.maxLength = 600;
  prompt.rows = 2;
  prompt.placeholder = "Profile sales, run my saved workflow, or chart revenue by region";
  const provider = element("select");
  provider.append(new Option("Ollama (local)","ollama"));
  const gemini = new Option("Gemini (free project)","gemini");
  gemini.disabled = true;
  provider.append(gemini);
  fetch("/api/commands").then(json).then(info => {
    gemini.disabled = !info.gemini;
    if (info.gemini && mode.value === "gemini" && !provider.disabled) provider.value = "gemini";
  }).catch(() => {});
  for (const [name,control] of [["Workspace request",prompt],["Workspace planner",provider]]) {
    const label = element("label",name);
    label.append(control);
    fields.append(label);
  }
  const review = element("section",undefined,"agent-review");
  const status = element("p",undefined,"analytics-status");
  status.setAttribute("role","status");
  review.hidden = true;
  const submit = element("button","Prepare workspace action","primary-button");
  fields.oninput = () => { review.hidden = true; status.textContent = ""; };
  const sequence = element("input");
  sequence.type = "checkbox";
  const sequenceLabel = element("label");
  sequenceLabel.append(sequence," Plan two or three steps");
  fields.append(sequenceLabel);
  form.append(element("h2","Workspace actions"), fields, submit, status, review);
  container.append(form);
  mountWorkspaceRecipes(container);
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const planner = provider.value;
    const project = currentProject.id;
    const source = dataset?.id || null;
    const snapshot = () => JSON.stringify([projects.map(item => [item.id,item.name]), savedQuestions,
      localStorage.getItem(projectKey("querypilot.workflow.v1"))]);
    const before = snapshot();
    review.hidden = true;
    setBusy(true);
    prompt.disabled = provider.disabled = sequence.disabled = submit.disabled = true;
    status.textContent = "Preparing a workspace action…";
    try {
      const plan = await json(await post("/api/commands",{command:"plan_workspace_action",planner,
        question:prompt.value.trim(),dataset:source,sequence:sequence.checked,projects:projects.slice(0,30).map(item => item.name),
        library:savedQuestions.slice(0,30).map(item => item.name),
        saved_workflow:Boolean(localStorage.getItem(projectKey("querypilot.workflow.v1")))}));
      if (plan.status !== "review") { status.textContent = plan.detail; return; }
      if (plan.steps) {
        const planned = plan.steps.map(step => {
          const [description] = prepareWorkspaceAction(step,planner);
          return {step,changes:workspaceChanges(step,description)};
        });
        const list = element("ol");
        for (const item of planned) {
          const row = element("li",item.step.section);
          row.append(agentChangeList(item.changes));
          list.append(row);
        }
        review.replaceChildren(element("h3","Review sequence"),list,
          button("Open step approvals", () => {
            review.hidden = true;
            openWorkspaceSequence(planned,planner,project,source);
          },"primary-button"),button("Discard plan", () => { review.hidden = true; },"download-button"));
        review.hidden = false;
        status.textContent = "Review the sequence. Each step will ask for approval.";
        return;
      }
      const [description,execute] = prepareWorkspaceAction(plan,planner);
      const changes = workspaceChanges(plan,description);
      const approve = button("Approve workspace action",async () => {
        if (busy) return;
        if (project !== currentProject.id || source !== (dataset?.id || null) || before !== snapshot()) {
          review.hidden = true;
          status.textContent = "Workspace changed. Prepare a new action.";
          return;
        }
        approve.disabled = true;
        let action;
        try {
          action = recordAgentAction(plan.section,planner,changes);
          await execute(action);
          if (!action.patch) updateAgentAction(action,"Dispatched","Open the destination to see the outcome.");
          status.textContent = "Approved action dispatched.";
        } catch (error) {
          if (action) updateAgentAction(action,"Failed",error.message);
          status.textContent = error.message;
        }
      },"primary-button");
      review.replaceChildren(element("h3","Review · " + plan.section),agentChangeList(changes),approve,
        button("Cancel",() => { review.hidden = true; status.textContent = "No action was run."; },"download-button"));
      review.hidden = false;
      status.textContent = "Waiting for your approval.";
    } catch (error) { status.textContent = error.message; }
    finally {
      setBusy(false);
      prompt.disabled = provider.disabled = sequence.disabled = submit.disabled = false;
    }
  };
}

function agentChangeList(items) {
  const list = element("ul",undefined,"agent-change-list");
  for (const item of items) list.append(element("li",item));
  return list;
}

function comparisonChanges(plan,publish,previousDraft) {
  const title = plan.question.slice(0,140);
  const previous = previousDraft ? JSON.parse(previousDraft).title : null;
  return [
    "Read temporary copies of " + plan.files.join(" and ") + "." +
      (plan.trim ? " Trim whitespace in the copies before comparing." : ""),
    publish ? "Add “" + title + "” to Canvas and Reports. Existing items stay in place."
      : previous ? "Replace the draft “" + previous + "” with “" + title + "”."
        : "Save a new CSV report draft named “" + title + "”.",
    "The source files and active dataset stay unchanged.",
    "Undo is available until the new item is edited or removed."
  ];
}

function workspaceChanges(plan,description) {
  const changes = [description];
  if (plan.action === "create_chart" && plan.args.destination === "publish") {
    changes.push("Adds one item to the shared Canvas and Reports collection. Undo removes that item if it is still unchanged.");
  } else if (["open_project","create_project"].includes(plan.action)) {
    changes.push("Opening a project may switch the active dataset. Project actions have no automatic undo.");
  } else {
    changes.push("Displays local results. No file, saved question, workflow or dataset will be overwritten.");
  }
  return changes;
}

function readAgentHistory() {
  return JSON.parse(localStorage.getItem(projectKey("querypilot.agentHistory.v1")) || "[]");
}

function writeAgentHistory(action) {
  const items = readAgentHistory().filter(item => item.id !== action.id);
  localStorage.setItem(projectKey("querypilot.agentHistory.v1"),
    JSON.stringify([action,...items].sort((a,b) => b.time - a.time).slice(0,12)));
  get("agent-activity")?.refreshHistory();
}

function recordAgentAction(section,planner,changes) {
  const action = {id:crypto.randomUUID(),time:Date.now(),section,planner,changes,state:"Approved"};
  writeAgentHistory(action);
  return action;
}

function updateAgentAction(action,state,detail) {
  action.state = state;
  action.detail = detail?.slice(0,400);
  writeAgentHistory(action);
}

function agentPatchKey(patch) {
  return patch.kind === "draft" ? projectKey("querypilot.csvReportDraft.v1") : chartStorageKey;
}

function commitAgentPatch(action,patch,value) {
  // Persist recovery information before the actual write. Reload can identify an applied patch.
  action.patch = patch;
  updateAgentAction(action,"Applying");
  const key = agentPatchKey(patch);
  try { localStorage.setItem(key,value); }
  catch (error) {
    delete action.patch;
    throw error;
  }
  try { updateAgentAction(action,"Applied"); }
  catch { /* The saved Applying record can be reconciled against the destination. */ }
}

function appendAgentChart(action,draft) {
  const charts = readReportCharts();
  if (charts.length >= 8) throw new Error("Reports is full. No existing item was changed.");
  const chart = {...draft,id:crypto.randomUUID(),created:new Date().toISOString()};
  commitAgentPatch(action,{kind:"append-chart",id:chart.id,after:JSON.stringify(chart)},
    JSON.stringify([...charts,chart]));
}

function mountAgentHistory(container) {
  const historyPanel = element("details",undefined,"agent-review");
  historyPanel.id = "agent-activity";
  const list = element("div");
  historyPanel.append(element("summary","Agent activity and recovery"),list);
  historyPanel.refreshHistory = () => {
    list.replaceChildren();
    let items;
    try { items = readAgentHistory(); }
    catch { list.textContent = "Local activity history could not be read."; return; }
    if (!items.length) list.append(element("p","No approved actions in this project yet."));
    for (const action of items) {
      const entry = element("article",undefined,"agent-activity-entry");
      const state = action.state === "Applying" ?
        (action.patch && agentPatchApplied(action.patch,localStorage.getItem(agentPatchKey(action.patch))) ?
          "Applied · recovered from interrupted activity update" : "Interrupted · no unchanged result found") : action.state;
      entry.append(element("h3",action.section + " · " + state),element("p",
        new Date(action.time).toLocaleString() + " · " + action.planner),agentChangeList(action.changes));
      if (action.detail) entry.append(element("p",action.detail));
      if (action.patch && ["Applied","Applying"].includes(action.state)) {
        const status = element("p");
        status.setAttribute("role","status");
        const undo = button("Review undo", () => {
          if (busy) return;
          const target = action.patch.kind === "draft" ?
            (action.patch.before ? "Restore the previous draft." : "Remove the newly saved draft.") :
            "Remove only the chart added by this action from Canvas and Reports.";
          if (!confirm(target)) return;
          try {
            const key = agentPatchKey(action.patch);
            const value = undoAgentPatch(action.patch,localStorage.getItem(key));
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key,value);
            delete action.patch;
            updateAgentAction(action,"Undone");
          } catch (error) { status.textContent = error.message; }
        },"download-button");
        entry.append(undo,status);
      }
      list.append(entry);
    }
  };
  historyPanel.refreshHistory();
  container.append(historyPanel);
}

get("developer-shortcut").addEventListener("click", () => get("preferences-dialog").close());

async function mountDeveloperMode(container) {
  const panel = element("section",undefined,"workflow-form");
  const status = element("p","Checking Developer Mode…","analytics-status");
  status.setAttribute("role","status");
  panel.append(status);
  container.append(panel);
  try {
    const info = await json(await fetch("/api/commands"));
    if (!info.developer_files?.length) {
      status.textContent = "Developer Mode is off. Set QUERYPILOT_DEV_ROOT to your local QueryPilot checkout and restart the app from that environment.";
      return;
    }
    const fields = element("div",undefined,"workflow-fields");
    const file = element("select");
    file.replaceChildren(...info.developer_files.map(name => new Option(name)));
    const planner = element("select");
    planner.append(new Option("Ollama (local)","ollama"));
    const gemini = new Option("Gemini (free project)","gemini");
    gemini.disabled = !info.gemini;
    planner.append(gemini);
    const start = element("input"), end = element("input");
    for (const input of [start,end]) { input.type = "number"; input.min = 1; input.value = 1; }
    const task = element("textarea");
    task.maxLength = 600;
    task.rows = 3;
    const share = element("input");
    share.type = "checkbox";
    const shareLabel = element("label");
    shareLabel.append(share," Allow Gemini to receive the selected code, filename and edit request.");
    shareLabel.hidden = true;
    planner.onchange = () => {
      share.checked = false;
      shareLabel.hidden = planner.value !== "gemini";
      review.replaceChildren();
    };
    const preview = element("pre",undefined,"developer-code");
    const review = element("section",undefined,"agent-review");
    const command = async (name,extra = {}) => json(await post("/api/commands",{command:name,file:file.value,...extra}));
    let source;
    async function process(job) {
      if (busy) return;
      setBusy(true);
      const controls = [file,planner,start,end,task,share,...panel.querySelectorAll("button")];
      controls.forEach(control => { control.disabled = true; });
      try { await job(); }
      catch (error) { status.textContent = error.message; }
      finally {
        controls.forEach(control => { control.disabled = false; });
        setBusy(false);
      }
    }
    const load = () => process(async () => {
      source = null;
      review.replaceChildren();
      preview.textContent = "";
      source = await command("dev_read");
      preview.textContent = source.source.split(/\r?\n/).map((line,index) => String(index+1).padStart(4) + "  " + line).join("\n");
      start.value = 1;
      end.value = Math.min(12,source.source.trimEnd().split(/\r?\n/).length);
      status.textContent = "Source loaded locally. Select the lines you want to change.";
    });
    for (const [name,input] of [["Source file",file],["Code planner",planner],["First line",start],
      ["Last line",end],["Requested edit",task]]) {
      const label = element("label",name);
      label.append(input);
      fields.append(label);
    }
    file.onchange = load;
    for (const input of [start,end,task]) input.addEventListener("input",() => review.replaceChildren());
    const request = button("Preview model context", () => process(async () => {
      review.replaceChildren();
      if (!source) throw new Error("Load the selected source file first.");
      const selection = {version:source.version,planner:planner.value,
        start:start.valueAsNumber,end:end.valueAsNumber,task:task.value};
      const context = await command("dev_context",selection);
      status.textContent = "Context prepared locally. No model request was sent.";
      const send = button(selection.planner === "gemini" ? "Send shown context to Gemini" : "Send shown context to local Ollama",
        () => process(async () => {
          status.textContent = "Waiting for a code proposal…";
          const result = await command("dev_plan",{...selection,context_id:context.context_id,share_source:share.checked});
          status.textContent = result.summary;
          if (result.status !== "review") return;
          const apply = button("Approve and edit this file",() => process(async () => {
            const response = await command("dev_apply",{edit_id:result.edit_id,approved:true});
            await refreshSource(response.detail);
          }),"primary-button");
          const runtime = developerRuntimeControls(() => command("dev_runtime",{edit_id:result.edit_id,approved:true}),process);
          review.replaceChildren(element("h2",result.file + " · proposed changes"),
            element("pre",result.diff,"developer-code"),runtime,apply,
            button("Discard proposal",() => review.replaceChildren(),"download-button"));
        }),"primary-button");
      review.replaceChildren(element("h2","Model context"),
        element("p","Estimated input: about " + context.input_tokens_estimate +
          " tokens. Output limit: " + context.output_token_limit + " tokens."),
        element("p",selection.planner === "gemini" ?
          "The displayed content will be sent to Google. Remove secrets or private data first." :
          "The displayed content will be sent to Ollama on this device."),
        element("pre",JSON.stringify({messages:context.messages,response_schema:context.response_schema},null,2),
          "developer-code"),send);
    }),"primary-button");
    async function refreshSource(message) {
      source = await command("dev_read");
      preview.textContent = source.source.split(/\r?\n/).map((line,index) => String(index+1).padStart(4) + "  " + line).join("\n");
      review.replaceChildren();
      status.textContent = message;
    }
    const undo = button("Review undo", () => process(async () => {
      const restoration = await command("dev_undo_preview");
      review.replaceChildren(element("h2",file.value + " · undo changes"),
        element("pre",restoration.diff,"developer-code"),
        button("Approve undo",() => process(async () => {
          const response = await command("dev_undo",{undo_id:restoration.undo_id,approved:true});
          await refreshSource(response.detail);
        }),"primary-button"),button("Cancel",() => review.replaceChildren(),"download-button"));
    }),"download-button");
    const check = button("Review syntax check", () => {
      if (!source) { status.textContent = "Load the file before reviewing a syntax check."; return; }
      const version = source.version;
      const detail = file.value.endsWith(".py") ? "Parse Python syntax without running the file" :
        "Run the fixed command node --check on a temporary JavaScript module copy";
      review.replaceChildren(element("h2","Approve syntax check"),element("p",detail + " · " + file.value),
        button("Approve check",() => process(async () => {
          const result = await command("dev_check",{version,approved:true});
          review.replaceChildren();
          status.textContent = result.detail;
        }),"primary-button"),button("Cancel",() => review.replaceChildren(),"download-button"));
    },"download-button");
    mountMultiFileDeveloper(container,info);
    panel.prepend(element("h2","Single file"),fields,shareLabel,request,check,undo);
    panel.append(preview,review);
    await load();
  } catch (error) { status.textContent = error.message; }
}

function mountMultiFileDeveloper(container,info) {
  const panel = element("details",undefined,"workflow-form agent-review");
  panel.append(element("summary","Multi-file edit and interactive style preview"));
  const picks = element("div",undefined,"developer-selections");
  const chosen = [];
  const review = element("section",undefined,"agent-review");
  const status = element("p",undefined,"analytics-status");
  status.setAttribute("role","status");
  function addSelection() {
    const row = element("div",undefined,"workflow-fields");
    const file = element("select"), first = element("input"), last = element("input");
    file.replaceChildren(...info.developer_files.map(name => new Option(name)));
    file.selectedIndex = chosen.length % info.developer_files.length;
    for (const input of [first,last]) { input.type = "number"; input.min = 1; }
    first.value = 1;
    last.value = 10;
    const entry = {file,first,last};
    chosen.push(entry);
    const view = element("pre",undefined,"developer-code");
    view.hidden = true;
    for (const [name,control] of [["Source file",file],["First line",first],["Last line",last]]) {
      const label = element("label",name);
      label.append(control);
      row.append(label);
    }
    file.onchange = () => { view.hidden = true; };
    row.append(button("View source lines", () => run(async () => {
      const data = await call("dev_read",{file:file.value});
      view.textContent = data.source.split(/\r?\n/).map((line,index) => (index+1) + "  " + line).join("\n");
      view.hidden = false;
    }),"download-button"),button("Remove selection",() => {
      chosen.splice(chosen.indexOf(entry),1);
      row.remove();
      view.remove();
      review.replaceChildren();
      add.disabled = false;
    },"download-button"));
    picks.append(row,view);
  }
  const add = button("Add source file",() => {
    if (chosen.length >= 4) return;
    addSelection();
    add.disabled = chosen.length >= 4;
    review.replaceChildren();
  },"download-button");
  addSelection();
  addSelection();
  const provider = element("select");
  provider.append(new Option("Ollama (local)","ollama"));
  const gemini = new Option("Gemini (free project)","gemini");
  gemini.disabled = !info.gemini;
  provider.append(gemini);
  const task = element("textarea");
  task.maxLength = 600;
  task.rows = 3;
  const fields = element("div",undefined,"workflow-fields");
  for (const [name,control] of [["Multi-file planner",provider],["Coordinated edit request",task]]) {
    const label = element("label",name);
    label.append(control);
    fields.append(label);
  }
  const call = async (command,payload) => json(await post("/api/commands",{command,...payload}));
  async function run(job) {
    if (busy) return;
    setBusy(true);
    const controls = [...panel.querySelectorAll("button,select,input,textarea")].filter(control => !control.disabled);
    controls.forEach(control => { control.disabled = true; });
    try { await job(); }
    catch (error) { status.textContent = error.message; }
    finally { controls.forEach(control => { control.disabled = false; }); setBusy(false); }
  }
  function invalidate() { review.replaceChildren(); status.textContent = ""; }
  picks.addEventListener("input",invalidate);
  fields.addEventListener("input",invalidate);
  const contextButton = button("Preview combined model context",() => run(async () => {
    invalidate();
    const payload = {planner:provider.value,task:task.value,files:chosen.map(entry => ({
      file:entry.file.value,start:entry.first.valueAsNumber,end:entry.last.valueAsNumber}))};
    const context = await call("dev_multi_context",payload);
    status.textContent = "Context prepared locally. No request was sent to the model.";
    const external = payload.planner === "gemini";
    const send = button(external ? "Approve sending shown context to Gemini" : "Request diff from local Ollama",
      () => run(async () => {
        status.textContent = "Preparing a combined diff…";
        const plan = await call("dev_multi_plan",{...payload,context_id:context.context_id,share_source:external});
        status.textContent = plan.summary;
        if (plan.status !== "review") { review.replaceChildren(); return; }
        const frameSpace = element("div");
        const preview = button("Open interactive style preview",() => run(async () => {
          const result = await call("dev_multi_preview",{edit_id:plan.edit_id});
          const frame = element("iframe",undefined,"developer-preview-frame");
          frame.title = "Interactive style preview of proposed HTML and CSS";
          frame.setAttribute("sandbox","");
          frame.src = result.path;
          frameSpace.replaceChildren(element("p","Try native controls with sample content. App scripts, form submission and external assets are disabled."),frame);
        }),"download-button");
        const checkSpace = element("div");
        const check = button("Review proposed-file checks", () => {
          checkSpace.replaceChildren(element("p","Python will parse proposed Python files. Node --check will validate temporary JavaScript modules. Proposed code will not execute."),
            button("Approve proposed-file checks", () => run(async () => {
              const result = await call("dev_multi_check",{edit_id:plan.edit_id,approved:true});
              checkSpace.replaceChildren(agentChangeList(result.checks.map(item =>
                item.file + " · " + item.status + " · " + item.detail)));
            }),"primary-button"),button("Cancel checks",() => checkSpace.replaceChildren(),"download-button"));
        },"download-button");
        const apply = button("Approve all file edits",() => run(async () => {
          const result = await call("dev_multi_apply",{edit_id:plan.edit_id,approved:true});
          status.textContent = result.detail;
          review.replaceChildren(element("p","Use the single-file syntax check controls to review and approve a check for each edited file."));
        }),"primary-button");
        const runtime = developerRuntimeControls(() => call("dev_multi_runtime",{edit_id:plan.edit_id,approved:true}),run);
        review.replaceChildren(element("h2","Combined diff"),element("p",plan.files.join(", ")),
          element("pre",plan.diff,"developer-code"),preview,runtime,check,apply,
          button("Discard proposal",invalidate,"download-button"),frameSpace,checkSpace);
      }),"primary-button");
    review.replaceChildren(element("h2","Review combined context"),
      element("p","Estimated input: about " + context.input_tokens_estimate + " tokens. Output limit: " + context.output_token_limit + "."),
      element("pre",JSON.stringify({messages:context.messages,response_schema:context.response_schema},null,2),"developer-code"),send);
  }),"primary-button");
  panel.append(element("p","Select a small range in each file. The preview displays HTML and CSS only."),picks,add,fields,contextButton,status,review);
  container.append(panel);
}

function openWorkspaceSequence(items,planner,project,source) {
  if (get("workspace-sequence")) return;
  const panel = element("aside",undefined,"agent-review workspace-sequence");
  panel.id = "workspace-sequence";
  panel.setAttribute("aria-label","Agent sequence");
  const status = element("p",undefined,"analytics-status");
  status.setAttribute("role","status");
  const contents = element("div");
  const definitions = () => JSON.stringify([savedQuestions,
    localStorage.getItem(projectKey("querypilot.workflow.v1"))]);
  const reviewedDefinitions = definitions();
  let index = 0, running = false, stopped = false;
  const close = button("Stop sequence",() => {
    stopped = true;
    if (!running) panel.remove();
    else status.textContent = "Stopping after the current approved step…";
  },"download-button");
  panel.append(element("h2","Agent sequence"),status,contents,close);
  document.body.append(panel);
  function renderStep() {
    contents.replaceChildren();
    if (index === items.length) {
      status.textContent = "All " + items.length + " steps finished. See Agent activity for individual results.";
      close.textContent = "Close";
      const naming = element("form",undefined,"workflow-fields");
      const label = element("label","Recipe name");
      const input = element("input");
      input.maxLength = 70;
      input.required = true;
      label.append(input);
      const save = element("button","Save workspace recipe","primary-button");
      naming.append(label,save);
      naming.onsubmit = event => {
        event.preventDefault();
        const name = input.value.trim();
        if (!name) return;
        try {
          const recipes = readWorkspaceRecipes();
          const existing = recipes.find(recipe => recipe.name.toLowerCase() === name.toLowerCase());
          if (existing && !confirm("Replace the recipe “" + existing.name + "”?")) return;
          if (!existing && recipes.length >= 20) throw new Error("This project already has 20 workspace recipes.");
          const recipe = {id:existing?.id || crypto.randomUUID(),name,steps:workspaceRecipeSteps(items.map(item => item.step))};
          writeWorkspaceRecipes([...recipes.filter(item => item !== existing),recipe]);
          status.textContent = "Recipe saved. Open Agent → Workspace recipes to replay it.";
          naming.remove();
        } catch (error) { status.textContent = error.message; }
      };
      if (items.length >= 2 && items.length <= 3) contents.append(naming);
      return;
    }
    const {step,changes} = items[index];
    status.textContent = "Step " + (index+1) + " of " + items.length + " · " + step.section;
    const approve = button("Approve step " + (index+1),async () => {
      if (running || busy || document.querySelector("dialog[open]")) return;
      if (project !== currentProject.id || source !== (dataset?.id || null) || reviewedDefinitions !== definitions()) {
        status.textContent = "The project, dataset, or a saved definition changed. Review the workflow again.";
        approve.disabled = true;
        return;
      }
      let entry;
      running = true;
      approve.disabled = true;
      try {
        const [,execute] = prepareWorkspaceAction(step,planner);
        entry = recordAgentAction(step.section,planner,changes);
        await execute(entry);
        if (!entry.patch) updateAgentAction(entry,"Completed");
        index++;
        if (!stopped) renderStep();
      } catch (error) {
        if (entry) updateAgentAction(entry,"Failed",error.message);
        status.textContent = "Sequence stopped. " + error.message;
        close.textContent = "Close";
      } finally {
        running = false;
        if (stopped) panel.remove();
      }
    },"primary-button");
    contents.append(agentChangeList(changes),approve);
  }
  renderStep();
}

function readWorkspaceRecipes() {
  return JSON.parse(localStorage.getItem(projectKey("querypilot.workspaceRecipes.v1")) || "[]");
}

function writeWorkspaceRecipes(recipes) {
  localStorage.setItem(projectKey("querypilot.workspaceRecipes.v1"),JSON.stringify(recipes));
  get("workspace-recipes")?.refreshRecipes();
}

function mountWorkspaceRecipes(container) {
  const panel = element("section",undefined,"agent-review");
  panel.id = "workspace-recipes";
  const status = element("p",undefined,"analytics-status");
  status.setAttribute("role","status");
  const saved = element("div");
  const review = element("div");
  panel.append(element("h2","Workspace recipes"),saved,status,review);
  container.append(panel);
  panel.refreshRecipes = () => {
    saved.replaceChildren();
    const recipes = readWorkspaceRecipes();
    if (!recipes.length) saved.append(element("p","Complete an approved sequence to save it as a recipe."));
    for (const recipe of recipes) {
      saved.append(button("Review " + recipe.name, () => {
        review.replaceChildren();
        status.textContent = "";
        try {
          const project = currentProject.id, source = dataset?.id || null;
          const planned = workspaceRecipeSteps(recipe.steps).map(step => {
            const [description] = prepareWorkspaceAction(step,"offline");
            return {step,changes:workspaceChanges(step,description)};
          });
          const list = element("ol");
          for (const item of planned) {
            const li = element("li",item.step.section);
            li.append(agentChangeList(item.changes));
            list.append(li);
          }
          review.append(element("h3",recipe.name),list,
            button("Open recipe approvals", () => {
              if (busy || get("workspace-sequence")) {
                status.textContent = "Finish or close the current sequence first.";
                return;
              }
              if (project !== currentProject.id || source !== (dataset?.id || null)) {
                status.textContent = "The project or dataset changed. Review the recipe again.";
                review.replaceChildren();
                return;
              }
              openWorkspaceSequence(planned,"recipe",project,source);
              review.replaceChildren();
            },"primary-button"),
            button("Cancel review", () => review.replaceChildren(),"download-button"));
          status.textContent = "Validated against the current workspace. No model call was made.";
        } catch (error) { status.textContent = error.message; }
      },"download-button"));
    }
  };
  panel.refreshRecipes();
}

function storyFact(chart) {
  const {result} = chart;
  if (!result?.rows?.length) return "This saved result has no matching rows.";
  if (result.truncated) return "This result reached the preview limit. The evidence shows only the returned rows.";
  if (chart.comparison) {
    const largest = result.rows.filter(row => Number.isFinite(row[3]))
      .sort((a,b) => Math.abs(b[3])-Math.abs(a[3]))[0];
    if (largest) return String(largest[0]) + " had the largest observed change, " +
      formatter.format(largest[3]) + " from the earlier to the current CSV.";
    return "This comparison has no groups with a numeric change in both periods.";
  }
  if (result.rows.length === 1 && result.columns.length === 1 && Number.isFinite(result.rows[0][0])) {
    return result.columns[0] + " was " + formatter.format(result.rows[0][0]) + " in the saved result.";
  }
  if (["bar","line","area","donut","treemap"].includes(chart.type) &&
      result.columns.length === 2 && result.rows.every(row => Number.isFinite(row[1]))) {
    const peak = result.rows.reduce((best,row) => row[1] > best[1] ? row : best);
    return "The highest " + result.columns[1] + " in the saved result was " +
      formatter.format(peak[1]) + " for " + String(peak[0] ?? "the missing group") + ".";
  }
  return result.rows.length + " rows are available in the supporting result.";
}

function openEvidenceStory() {
  const charts = readReportCharts();
  if (!charts.length) { notify("Pin a result before opening an evidence story."); return; }
  const dialog = element("dialog");
  dialog.setAttribute("aria-label","Evidence story");
  const top = element("div",undefined,"panel-heading");
  const report = element("main",undefined,"evidence-story");
  const heading = reportTitle();
  const intro = element("ol",undefined,"story-summary");
  report.append(element("h1",heading),intro);
  for (const [index,chart] of charts.entries()) {
    const id = "story-evidence-" + index;
    const item = element("li",storyFact(chart) + " ");
    const anchor = element("a","See evidence");
    anchor.href = "#" + id;
    const section = element("section",undefined,"story-evidence");
    section.id = id;
    const wrap = element("div",undefined,"table-wrap");
    wrap.append(dataTable(chart.result));
    section.append(element("h2",chart.title),element("p",chart.source || "Saved result"),wrap);
    if (chart.note) section.append(element("p",chart.note));
    if (chart.sql) section.append(element("h3","SQL"),element("pre",chart.sql));
    anchor.onclick = event => {
      event.preventDefault();
      section.scrollIntoView({block:"nearest"});
      section.tabIndex = -1;
      section.focus({preventScroll:true});
    };
    item.append(anchor);
    intro.append(item);
    report.append(section);
  }
  const exportStory = () => {
    if (!confirm("Download a local HTML report containing the saved rows and SQL shown in this story?")) return;
    const style = "body{font:16px system-ui;margin:2rem;max-width:72rem;color:#172032}section{margin:2rem 0}table{border-collapse:collapse}td,th{padding:.45rem;border:1px solid #d5d9e2;text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere}li{margin:.55rem 0}";
    const file = new Blob(["<!doctype html><html lang='en'><meta charset='utf-8'><title>QueryPilot evidence story</title><style>",
      style,"</style><body>",report.outerHTML,"</body></html>"],{type:"text/html;charset=utf-8"});
    const url = URL.createObjectURL(file);
    const link = element("a");
    link.href = url;
    link.download = "querypilot-evidence-story.html";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  };
  top.append(element("h2","Evidence story"),button("Download HTML",exportStory,"download-button"),
    button("Close",() => dialog.close(),"link-button"));
  dialog.append(top,report);
  dialog.addEventListener("close",() => dialog.remove(),{once:true});
  document.body.append(dialog);
  dialog.showModal();
}

function developerRuntimeControls(capture,run) {
  const controls = element("section",undefined,"agent-review");
  const review = element("div");
  const reveal = button("Review isolated runtime preview", () => {
    review.replaceChildren(element("p","Run proposed Python and JavaScript in the local QueryPilot preview container. "
      + "It uses synthetic retail data, no network, no credentials, and a read-only source copy. "
      + "It stops after capturing the Analytics screen. No edits are applied."),
      button("Approve running proposed code",() => run(async () => {
        review.replaceChildren(element("p","Waiting for the isolated backend and browser…"));
        try {
          const result = await capture();
          const image = element("img",undefined,"developer-runtime-image");
          image.alt = "Analytics screenshot from the isolated runtime using synthetic data";
          image.src = result.path;
          review.replaceChildren(element("p","The isolated backend returned synthetic data and JavaScript mounted Analytics."),image);
        } catch (error) { review.textContent = error.message; }
      }),"primary-button"),button("Cancel",() => review.replaceChildren(),"download-button"));
  },"download-button");
  controls.append(reveal,review);
  return controls;
}

function mountWorkflowBuilder(container) {
  const panel = element("details",undefined,"workflow-form agent-review");
  panel.append(element("summary","Workflow builder"));
  const key = projectKey("querypilot.workflowGraphs.v1");
  const read = () => JSON.parse(localStorage.getItem(key) || "[]");
  const types = {
    profile_table:"Profile a table",create_chart:"Build a chart",run_saved_question:"Run a saved question",
    run_saved_workflow:"Run the saved analyst workflow",simulate_revenue:"Run a revenue scenario"
  };
  const firstTable = dataset?.tables[0]?.name || "";
  const initialArgs = {
    profile_table:{target:firstTable},
    create_chart:{target:firstTable,operation:"count",measure:"",group:"",chart:"bar",destination:"preview"},
    run_saved_question:{target:""},run_saved_workflow:{},
    simulate_revenue:{price:500,units:1000,price_change:10,volume_change:-5}
  };
  const editor = element("div",undefined,"builder-nodes");
  const controls = element("div",undefined,"workflow-fields");
  const status = element("p",undefined,"analytics-status");
  const review = element("section",undefined,"agent-review");
  review.hidden = true;
  status.setAttribute("role","status");
  const type = element("select");
  type.replaceChildren(...Object.entries(types).map(([value,label]) => new Option(label,value)));
  const stored = element("select");
  const name = element("input");
  name.maxLength = 70;
  let nodes = [];
  function labelled(label,input) {
    const node = element("label",label);
    node.append(input);
    return node;
  }
  function refreshSaved(id = "") {
    stored.replaceChildren(new Option("New workflow",""),...read().map(item => new Option(item.name,item.id)));
    stored.value = id;
  }
  function invalidate() { review.hidden = true; status.textContent = ""; }
  function redraw() {
    editor.replaceChildren();
    for (const [index,node] of nodes.entries()) {
      const card = element("article",undefined,"builder-node");
      card.append(element("h3",(index+1) + ". " + types[node.step.action]));
      const fields = element("div",undefined,"workflow-fields");
      const args = node.step.args;
      for (const key of Object.keys(args)) {
        let control;
        const table = dataset?.tables.find(item => item.name === args.target);
        let values;
        if (node.step.action === "run_saved_question" && key === "target") values = savedQuestions.map(item => item.name);
        else if (key === "target") values = (dataset?.tables || []).map(item => item.name);
        else if (key === "operation") values = ["count","sum","average"];
        else if (key === "group" || key === "measure") values = ["",...(table?.columns || []).map(item => item.name)];
        else if (key === "chart") values = ["bar","line"];
        else if (key === "destination") values = ["preview","publish"];
        if (values) {
          control = element("select");
          const options = new Set(["",args[key],...values]);
          control.append(...[...options].map(value => new Option(value || "Choose an option",value)));
          control.value = args[key];
        } else {
          control = element("input");
          control.type = "number";
          control.step = "any";
          control.value = args[key];
        }
        control.onchange = () => {
          args[key] = values ? control.value : control.valueAsNumber;
          invalidate();
          if (key === "target") redraw();
        };
        fields.append(labelled(({target:"Target",group:"Group by",measure:"Measure",price:"Unit price",
          units:"Units",price_change:"Price change (%)",volume_change:"Volume change (%)"})[key] || key,control));
      }
      card.append(fields);
      if (nodes.length > 1) {
        const dependencies = element("fieldset");
        dependencies.append(element("legend","Run after"));
        for (const [position,other] of nodes.entries()) {
          if (other.id === node.id) continue;
          const toggle = element("input");
          toggle.type = "checkbox";
          toggle.checked = node.after.includes(other.id);
          toggle.onchange = () => {
            node.after = toggle.checked ? [...node.after,other.id] : node.after.filter(id => id !== other.id);
            invalidate();
          };
          dependencies.append(labelled((position+1)+". "+types[other.step.action],toggle));
        }
        card.append(dependencies);
      }
      card.append(button("Remove step",() => {
        nodes = nodes.filter(item => item !== node);
        for (const other of nodes) other.after = other.after.filter(id => id !== node.id);
        invalidate();
        redraw();
      },"download-button"));
      editor.append(card);
    }
    if (!nodes.length) editor.append(element("p","Add steps and choose their dependencies."));
  }
  stored.onchange = () => {
    const item = read().find(workflow => workflow.id === stored.value);
    nodes = item ? structuredClone(item.nodes) : [];
    name.value = item?.name || "";
    invalidate();
    redraw();
  };
  controls.append(labelled("Saved workflow graph",stored),labelled("Workflow name",name),labelled("Step type",type));
  const add = button("Add workflow step",() => {
    if (nodes.length >= 10) { status.textContent = "A workflow can have up to ten steps."; return; }
    nodes.push({id:crypto.randomUUID(),after:[],step:{action:type.value,args:{...initialArgs[type.value]}}});
    invalidate();
    redraw();
  },"download-button");
  const save = button("Save workflow graph",() => {
    try {
      workflowOrder(nodes);
      const title = name.value.trim();
      if (!title) throw new Error("Enter a workflow name.");
      const items = read();
      const selected = items.find(item => item.id === stored.value);
      const named = items.find(item => item.name.toLowerCase() === title.toLowerCase());
      if (selected && named && selected.id !== named.id) {
        throw new Error("Another saved workflow already uses this name.");
      }
      const existing = selected || named;
      if (existing && !confirm("Replace the saved workflow “"+existing.name+"”?")) return;
      if (!existing && items.length >= 20) throw new Error("This project holds up to twenty workflow graphs.");
      const graph = {id:existing?.id || crypto.randomUUID(),name:title,nodes};
      localStorage.setItem(key,JSON.stringify([...items.filter(item => item !== existing),graph]));
      refreshSaved(graph.id);
      status.textContent = "Workflow graph saved locally.";
    } catch (error) { status.textContent = error.message; }
  },"download-button");
  const preview = button("Review workflow run",() => {
    try {
      const project = currentProject.id, source = dataset?.id || null;
      const planned = workflowOrder(nodes).map(({step}) => {
        const [description] = prepareWorkspaceAction(step,"offline");
        return {step,changes:workspaceChanges(step,description)};
      });
      const ordered = element("ol");
      for (const item of planned) {
        const line = element("li",item.step.section);
        line.append(agentChangeList(item.changes));
        ordered.append(line);
      }
      review.replaceChildren(element("h3","Execution order"),ordered,button("Open workflow approvals",() => {
        if (busy || get("workspace-sequence")) { status.textContent = "Finish the active run first."; return; }
        if (project !== currentProject.id || source !== (dataset?.id || null)) {
          invalidate();
          status.textContent = "The workspace changed. Review the workflow again.";
          return;
        }
        openWorkspaceSequence(planned,"workflow",project,source);
        review.hidden = true;
      },"primary-button"),button("Cancel review",invalidate,"download-button"));
      review.hidden = false;
      status.textContent = "Each step needs approval. Dependencies order steps within the active dataset.";
    } catch (error) {
      review.hidden = true;
      status.textContent = error.message;
    }
  },"primary-button");
  panel.append(element("p","Build a dependency graph of local actions. Steps run on the active dataset in dependency order."),
    controls,add,save,preview,status,editor,review);
  refreshSaved();
  redraw();
  container.append(panel);
}

function applyGeminiAvailability(settings) {
  const enabled = Boolean(settings?.key_configured && settings?.free_project_confirmed);
  for (const option of document.querySelectorAll('select option[value="gemini"]')) {
    const select = option.closest("select");
    option.disabled = !enabled;
    if (!enabled && select.value === "gemini") {
      const fallback = [...select.options].find(item => !item.disabled && item.value === "offline") ||
        [...select.options].find(item => !item.disabled);
      select.value = fallback?.value || "";
      if (select !== mode) select.dispatchEvent(new Event("change",{bubbles:true}));
    }
  }
  const hint = get("gemini-setup-hint");
  hint.hidden = enabled;
  hint.textContent = settings?.settings_available
    ? "Open Gemini API key below to enable this planner."
    : "Set GEMINI_API_KEY and QUERYPILOT_GEMINI_FREE_PROJECT=1 in the environment, or save your key in the Windows app.";
  return enabled;
}

async function configureGeminiSettings() {
  const panel = get("gemini-settings");
  const form = get("gemini-key-form");
  const input = get("gemini-key");
  const confirmed = get("gemini-free-project");
  const remove = get("gemini-remove-key");
  const status = get("gemini-key-status");
  function showState(settings) {
    applyGeminiAvailability(settings);
    remove.hidden = !settings.saved_key && !settings.storage_error;
    status.textContent = settings.storage_error ? "Windows could not read the saved key. Replace or remove it." :
      settings.saved_key ? "A key is saved for this Windows account." :
      settings.key_configured ? "A key is available from the launch environment." : "No key is saved.";
  }
  try {
    const settings = await json(await fetch("/api/desktop/gemini"));
    if (!settings.settings_available) return;
    panel.hidden = false;
    showState(settings);
  } catch { return; }
  async function change(action) {
    const controls = [...form.elements];
    const payload = action === "save" ? {action,key:input.value,free_project:confirmed.checked} : {action};
    controls.forEach(control => { control.disabled = true; });
    status.textContent = action === "save" ? "Saving with Windows protection…" : "Removing saved key…";
    try {
      const settings = await json(await post("/api/desktop/gemini",payload));
      showState(settings);
      if (action === "save") {
        mode.value = "gemini";
        localStorage.setItem("querypilot.planner","gemini");
        status.textContent = "Key saved. Gemini is selected. No model request was made.";
      } else {
        status.textContent = settings.key_configured ? "Saved key removed. The launch environment still provides a key." :
          "Saved key removed. Gemini is off.";
        if (!settings.key_configured && localStorage.getItem("querypilot.planner") === "gemini") {
          localStorage.setItem("querypilot.planner","offline");
        }
      }
    } catch (error) { status.textContent = error.message; }
    finally {
      input.value = "";
      confirmed.checked = false;
      controls.forEach(control => { control.disabled = false; });
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    change("save");
  };
  remove.onclick = () => { if (confirm("Remove the Gemini key saved by QueryPilot on this device?")) change("remove"); };
  get("preferences-dialog").addEventListener("close", () => {
    input.value = "";
    confirmed.checked = false;
  });
}
