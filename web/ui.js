"use strict";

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
const savedKey = "querypilot.saved-questions.v1";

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
  for (const id of ["load-sample", "file-picker", "remove-dataset", "mode", "repair-demo"]) {
    get(id).disabled = busy;
  }
  get("run-query").disabled = busy || !dataset;
  get("run-query").textContent = busy ? "Working…" : openedQuestion ? "Run saved query →" : "Run query →";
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
        columns: ["Column", "Type", "Missing values", "Missing %"],
        rows: result.columns.map((column) => [
          column.name, column.type, column.missing,
          result.row_count ? formatter.format(column.missing * 100 / result.row_count) + "%" : "—",
        ]),
      }));
      const summary = element("p", `${formatter.format(result.row_count)} rows · ${result.columns.length} columns. Empty or whitespace-only text and NULL values count as missing.`, "health-summary");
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
  get("remove-dataset").hidden = !dataset;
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
  render([]);
  if (openedQuestion) showSavedSql();
}

function setView(chart) {
  get("show-table").setAttribute("aria-pressed", String(!chart));
  get("show-chart").setAttribute("aria-pressed", String(chart));
  get("result-table").hidden = chart;
  get("chart").hidden = !chart;
}

function downloadResults() {
  const result = activeEvents.at(-1)?.result;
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

function renderChart(result) {
  const chart = get("chart");
  chart.replaceChildren();
  const compatible = result.columns.length === 2 && result.rows.length > 0
    && result.rows.length <= 16 && result.rows.every(([label, value]) =>
      typeof label === "string" && typeof value === "number" && value >= 0);
  get("show-chart").disabled = !compatible;
  get("show-chart").title = compatible ? "" : "Chart needs up to 16 labels with nonnegative numeric values.";
  if (!compatible) return;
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
  get("answer").textContent = finished ? final.detail : waiting ? "The workflow is running…" :
    "Run a question to see the answer and its supporting rows.";
  get("elapsed").textContent = typeof final?.elapsed_ms === "number" ? `${formatter.format(final.elapsed_ms)} ms` : "";
  get("request-id").textContent = final?.request_id ? `Run ${final.request_id}` : "";
  get("clarification").hidden = status !== "clarification" || !final.options?.length;
  get("clarification").replaceChildren(...(status === "clarification" ? final.options || [] : [])
    .map((option) => button(option, () => ask(option))));
  get("evidence").hidden = !result;
  get("download-results").disabled = !result?.rows.length;
  if (result) {
    const count = result.rows.length;
    get("row-meta").textContent = `${formatter.format(count)} ${count === 1 ? "row" : "rows"}${result.truncated ? " · preview limit" : ""}`;
    get("result-table").replaceChildren(dataTable(result));
    renderChart(result);
    setView(preferredView === "chart" && !get("show-chart").disabled);
  } else {
    get("result-table").replaceChildren();
    get("chart").replaceChildren();
  }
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
  questionInput.readOnly = Boolean(entry);
  get("examples").hidden = Boolean(entry);
  if (entry) {
    questionInput.value = entry.question;
    activeEvents = [];
    selectedHistory = null;
    renderHistory();
    render([]);
    showSavedSql();
    get("toggle-dataset").setAttribute("aria-expanded", "false");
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
  for (const entry of savedQuestions) {
    const item = button(entry.name, () => { if (!busy) selectSaved(entry); });
    item.setAttribute("aria-current", String(entry === openedQuestion));
    list.append(item);
  }
}

async function ask(question, seeded = false, saved = null) {
  if (busy || !dataset || !question.trim()) return;
  if (!saved && openedQuestion) selectSaved(null);
  questionInput.value = question;
  setBusy(true);
  activeEvents = [];
  selectedHistory = null;
  renderHistory();
  render(activeEvents, true);
  try {
    const selectedMode = saved ? "offline" : mode.value;
    const response = await post("/api/query", {
      question, mode: selectedMode, repair_demo: seeded, dataset: dataset.id,
      ...(saved ? {saved: {sql: saved.sql, references: saved.references}} : {}),
    });
    if (!response.ok) await json(response);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (line) activeEvents.push(JSON.parse(line));
      }
      render(activeEvents, true);
    }
    if (!terminal.has(activeEvents.at(-1)?.status)) throw new Error("The connection closed before the run finished.");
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

async function switchDataset(path, payload) {
  setBusy(true);
  notify(path === "/api/dataset" ? "Importing dataset…" : "");
  try {
    const body = typeof payload === "function" ? await payload() : payload;
    const result = await json(await post(path, body));
    setDataset(result);
    if (!openedQuestion) questionInput.value = "";
    notify(result.dataset?.warnings.join(" ") || "");
  } catch (error) {
    notify(error.message, true);
  } finally {
    setBusy(false);
  }
}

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
  get("save-dialog").showModal();
  get("save-name").select();
});
get("cancel-save").addEventListener("click", () => get("save-dialog").close());
get("save-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = get("save-name").value.trim();
  const final = activeEvents.at(-1);
  if (!name || final?.status !== "completed") return;
  const entry = {name, question: final.question, sql: final.sql, references: final.references};
  get("save-dialog").close();
  try {
    if (savedQuestions.length >= 100) throw new Error("This browser already holds 100 saved questions.");
    const next = [entry, ...savedQuestions];
    localStorage.setItem(savedKey, JSON.stringify(next));
    savedQuestions = next;
    renderSavedQuestions();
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
get("file-picker").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  const tableName = get("csv-table-name").value.trim();
  event.target.value = "";
  if (!files.length) return;
  if (files.length > 8 || files.reduce((total, file) => total + file.size, 0) > 12 * 1024 * 1024) {
    notify("Choose at most eight files with a combined size of 12 MB or less.", true);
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
const datasetToggle = get("toggle-dataset");
datasetToggle.addEventListener("click", () => {
  const opening = datasetToggle.getAttribute("aria-expanded") === "false";
  datasetToggle.setAttribute("aria-expanded", String(opening));
  if (opening) get("file-picker").focus({preventScroll: true});
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && datasetToggle.getAttribute("aria-expanded") === "true"
      && datasetToggle.getClientRects().length && !get("preview-dialog").open && !event.defaultPrevented) {
    datasetToggle.setAttribute("aria-expanded", "false");
    datasetToggle.focus();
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
  setBusy(true);
  try {
    setDataset(await json(await fetch("/api/dataset")));
  } catch {
    notify("The QueryPilot server is unavailable. Start it and reload the page.", true);
  } finally {
    setBusy(false);
  }
  if (dataset?.sample) await ask(sampleQuestion);
}

initialize();
