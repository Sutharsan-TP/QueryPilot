# QueryPilot

QueryPilot turns questions about SQLite and CSV datasets into read-only SQL. The workspace shows the SQL, the database result, and the steps that led to the answer. The bundled retail dataset and seeded repair make the workflow reproducible for an Agentic AI PBL demonstration.

## Run locally

Use Python 3.11 or newer with SQLite 3.37 or newer. From the extracted `QueryPilot` folder, run:

```powershell
python -B app.py
```

Open [QueryPilot on this computer](http://127.0.0.1:8765). Use `python -B app.py --port 8766` if port 8765 is occupied. The default edition uses the Python standard library and starts with the synthetic retail dataset loaded.

Upload a standalone SQLite database (`.sqlite`, `.sqlite3`, or `.db`) or up to eight UTF-8 CSVs with headers and a combined limit of 12 MB. For a database using write-ahead logging, export a standalone copy before uploading. The app opens a temporary copy. CSV headers are normalized and the schema retains the original names. Empty CSV fields become SQL NULL. Server working copies are removed on replacement, removal, one hour of inactivity, or normal server shutdown. Run history lives in the current browser tab and resets when the dataset changes or the page reloads.

### Save and rerun a question

1. Run a query successfully and click **Save question**. Give it a name you can recognize later.
2. Reopen QueryPilot in the same browser at the same local address and port. Select the question from **Saved questions**.
3. Upload a replacement CSV. If its filename changed, expand **CSV table name** before uploading and enter the original table name shown in the schema. This override applies to single CSV uploads.
4. Click **Run saved query**. QueryPilot validates the exact saved SQL and checks its referenced tables, columns, and declared types against the current dataset. If they differ, rerun the original question as a new query after checking the schema.

The browser stores the name, question, SQL, and schema references. It stores result rows only if you explicitly save a period baseline. Use **Health check** under a table in the sidebar to see its total rows, column types, and missing-value counts and percentages. The check counts SQL NULL and whitespace-only text. Saving, health checks, and replay require no language model or online API.

### Compare recurring CSV uploads

1. Upload last week's CSV. Click **Save current CSV as preset** to remember its table name, columns, and types. Run and save a question, then open it from **Saved questions** and run the saved SQL.
2. Click **Save period baseline** and label the result (for example, “Last week”). A baseline supports a single numeric result or up to 100 unique groups with one numeric measure.
3. Select the preset and upload this week's CSV. Review the column mappings, especially any renamed headers. The preset retains expected types and stops the import if a required mapping is missing or an incoming numeric column contains incompatible values. The previous dataset stays active if the import fails.
4. Click **Run saved query**, then **Compare periods**. The comparison uses complete returned results before any display filters and shows absolute and percentage changes, plus categories that appeared or disappeared. Percentage change is unavailable for a zero or missing baseline.

Presets and snapshots stay in the same browser profile and local app address. A snapshot stores the displayed metric values and group labels, while CSV files remain temporary by default. These features use no model calls.

### Reviewed metrics, follow-up filters, and dashboard

- Choose **Define metric**, then pick a table and calculation. For example, choose **Sum of differences** with `revenue` and `profit`. Preview the result and inspect the SQL. Choose **Save question** and check **I reviewed the SQL and results** to keep your definition and exact SQL for future runs.
- Use **Filter returned rows** to narrow a result table or chart. Choose a column and enter an exact value or a short follow-up like `Only the South`. The filter works on the returned preview, and CSV export uses the filtered rows. Clear it to see the original result. Saved questions retain the original SQL.
- Open a saved question and click **Pin to dashboard**. Open **Dashboard** to see the refreshed results of up to eight pinned queries. After uploading a new CSV, open the dashboard again or click **Refresh all**. Each card validates its saved SQL against the current dataset and displays an error if its schema changed.

The metric builder, result filters, and dashboard refresh use no models or online services. Saved definitions and pins stay in the browser where you created them.

### Print reports and rerun SQL with a filter

- Open **Dashboard**, refresh the cards, and choose **Print report**. The print view includes the active dataset, report time, results, reviewed metric definitions, and SQL for each card. Choose a printer or **Save as PDF** in your browser.
- In a query result, open **Follow up · rerun SQL**, choose a source column, and enter an exact value such as `Only the South` for the `region` column. QueryPilot adds the predicate before grouping, ranking, and limiting rows, then validates and reruns the SQL locally. This works with simple single-table SELECTs. Text comparisons follow SQLite's equality rules. To return to the original query, open it from **Recent runs**.

### Join two tables visually

Upload both CSVs and choose **Join tables**. Select a detail table first and a lookup table second. Choose the key on each side, a lookup column to group by, and either a row count or the sum of a numeric detail column. **Check join** reports unmatched rows and previews their keys. If a detail row matches multiple lookup rows, QueryPilot reports the extra copies and blocks the summary. Repeated keys in the first table are valid when each detail row has at most one lookup match.

Try `evaluation/fixtures/work_orders.csv` and `evaluation/fixtures/crews.csv`. Use `work_orders` first, `crews` as the lookup, `crew_id` on both sides, and `crew_name` for grouping. Summing `labor_hours` should return Juniper 13, Cedar 9, Maple 8, and Birch 6. Saved join queries repeat the duplicate check on replacement data, including when refreshed on a dashboard. All checks run locally in SQLite. Large joins that exceed the query time limit stop without producing a summary.

### Optional local model for free-form questions

Install and start [Ollama](https://ollama.com/download), then download the pretrained model once:

```powershell
ollama pull qwen2.5-coder:1.5b
python -B app.py
```

Choose **Ollama (local)** in QueryPilot. The 4-bit [Qwen2.5-Coder 1.5B](https://ollama.com/library/qwen2.5-coder:1.5b) download is approximately 986 MB. QueryPilot uses a 2,048-token context and first tries its existing Offline rules to skip model loading for supported questions. The model receives only the question, schema metadata, and any previous SQL draft and SQLite error during its one allowed repair. SQLite still validates and executes the query. Ollama mode uses loopback and needs neither an API key nor training.

Try **What is the combined revenue from orders above 400?** on the retail dataset and compare the result with the expected **1,355**. Inspect the SQL, since a valid query may still answer a different question. Model speed and accuracy vary by hardware and question. The integration tests use mocked model responses and can be run with `python -B -m unittest test_ollama`. **Offline** remains the default and works when Ollama is unavailable.

### Optional hosted model

Set `OPENAI_API_KEY` in your local environment and set `QUERYPILOT_MODEL` to an enabled OpenAI model that supports Chat Completions JSON mode and `max_completion_tokens`. Restart the server and select **OpenAI model** in the Planner control. The server sends the question and table and column metadata. Repair can also send the previous SQL and SQLite error. Query result rows stay local. Use a public or synthetic dataset for the demo.

The OpenAI adapter uses the documented Chat Completions JSON interface. [OpenAI API reference](https://developers.openai.com/api/reference/resources/chat)

### Optional LangGraph runner

```powershell
python -m pip install -r requirements-langgraph.txt
python -B app.py --engine langgraph
python -B benchmark.py --engine langgraph --json benchmark-langgraph-results.json
```

Both runners use the same nodes and transition rules. SQLite's own parser and authorizer implement the SQL gate. The local web server uses `http.server`. Both runners passed the bundled benchmark using the offline planner. The OpenAI adapter still needs a live test with a configured model and credentials.

## Five-minute demo

1. Open QueryPilot. The example **Revenue by region** returns North at **1,275**, followed by West at **1,245**. Show the table, chart, SQL, and validation status.
2. Click **Compare regions**. The agent asks you to choose a metric. Select **Which region has the highest profit?** to get West at **551**.
3. Click **Try seeded repair**. Open **View failed SQL** to show the deliberately misspelled column. Follow the trace through SQLite's schema error, revised SQL, revalidation, and successful execution.
4. Enter **Drop the sales table**. The workflow stops with a rejection and no execution. The benchmark tests the independent SQL gate with candidate statements as well.
5. Upload both files in `fixtures/`. Expand the tables and preview their rows. Ask **Average score in lab_results** to get **86**. The imported student codes preserve leading zeros.

## How the workflow works

```text
Resolve schema -> Plan SQL -> Validate -> Execute -> Explain
                      |          |           |
                      |          +-----------+--> Repair -> Validate
                      |
                      +--> Clarification / unsupported / rejected
```

Each run retains the question, current SQL, validation and execution status, elapsed time, result preview, and number of repairs. Policy rejections stop immediately. Eligible syntax or schema errors can trigger up to two repairs. Every revised query returns through validation. The seeded demonstration injects one known typo into the draft to make that path repeatable. Summaries are built from returned values.

The validator prepares one SELECT using SQLite's `EXPLAIN` under an explicit table, column, and function allowlist. The executor applies the same authorizer on a separate read-only connection. It enforces a two-second database budget, a 500-row preview limit, and a roughly 512 KiB row-data limit. Views, virtual tables, leading comments, and WITH-prefixed statements are outside the supported SQL subset. Table previews use the same controls.

The app runs as one local workspace per server process. Offline mode covers the retail examples, plus count, preview, and basic aggregation on named tables and columns. Example patterns include `Count rows in labs`, `Show first 5 rows in lab_results`, and `Maximum hours in lab_results`. Offline mode also supports grouping and exact-match filters using the names shown in the schema. Try `Average score by lab in lab_results` or `Count rows in lab_results where lab = 'AI'`. Grouping and filtering also work together. Put filter values in single quotes and double any apostrophes inside the value. Text comparisons follow SQLite’s equality rules, which are case-sensitive for the bundled CSVs. Use the optional model mode for free-form questions within the supported SQL subset. SQLite database uploads show table and column names without counting every table on import. A value that exceeds the browser's safe integer range is returned as text so its digits stay exact.

## Reproduce the benchmark

```powershell
python -B benchmark.py --json benchmark-results.json
```

The fixed evaluation covers 44 questions across two schemas, labelled with expected rows or terminal states. It also evaluates 12 blocked SQL candidates and 13 workflow checks, including a read-only join, CSV validation, caps on query time and output, and bounded repairs with stubbed model proposals. The command exits with a nonzero status if a check fails. The bundled `benchmark-results.json` and `benchmark-langgraph-results.json` contain expected and observed results, SQL, environment details, and measured offline latency for each runner. These measurements cover the fixture and planner described in the reports. Live model accuracy, hosted latency, and participant satisfaction require separate evaluation.

## Source guide

| File | Responsibility |
| --- | --- |
| `app.py` | Local API, temporary dataset lifecycle, and streamed workflow events |
| `database.py` | CSV conversion, schema discovery, query preparation and bounded execution |
| `planner.py` | Synthetic retail data, offline planner, and optional OpenAI adapter |
| `workflow.py` | Stateful routing, validation, repair, execution, and summaries |
| `web/` | Browser workspace, schema, tables, charts, trace, and recent runs |
| `benchmark.py` | Reproducible evaluation and JSON report |

## Windows desktop build

Install the packages in requirements-windows.txt and make NSIS available on PATH.
Run `build-windows.ps1` to produce `dist/QueryPilot-Setup.exe`. The app uses
the Microsoft Edge WebView2 Runtime and stores projects and preferences in
the current Windows user's QueryPilot WebView profile.

For an update, bump VERSION in desktop.py and publish QueryPilot-Setup.exe
as an asset on a stable GitHub release tagged with that version (for example,
v0.2.0). Settings checks the latest stable release and verifies the downloaded
installer against the SHA-256 digest returned by GitHub. Close QueryPilot
before continuing with an upgrade installer.


### Local project recovery and review

In Data, enable **Keep uploads on this device** before importing. QueryPilot saves the latest two successful uploads including mappings in IndexedDB in this profile at this local address. These copies are not encrypted by QueryPilot. Use one active tab per server. Reopen the project to restore its file after a restart. Restore previous upload goes through the replacement review. Turning retention off deletes both copies. Saved questions, charts and notes remain in local storage. Export a portable project for independent backup before clearing app data or changing devices. Version 2 includes metric definitions and accepts version 1 imports. Upload history stays on this device.

Save definitions in the metric editor. Data lists dependencies by table. The replacement review calculates each metric across all rows, without grouping, and compares current and incoming values. Reports keep saved results until refreshed. Open See calculation to inspect evidence or freeze a chart. Investigate change supports monthly counts and totals with a bounded source-row preview.

Settings can export a technical summary locally. No diagnostic data is submitted. The Windows build runs the new installer with `/S /VERIFYONLY` to extract the executable in a temporary directory and verify packaged assets. Only use that flag on builds that support it. Before releasing, run the unit tests and build the Windows installer. Test installation and upgrade in a disposable Windows profile, relaunch a retained project, check both themes at 100%, 125% and 150% scaling, then compare page preview with Print to PDF.


### Workspace overview

Use Ctrl+K to search projects and jump to workspace actions. Canvas lays out charts pinned to Reports, with drag reordering and keyboard-accessible move and resize controls. Workflows runs a table profile and one validated metric locally. Review the actual execution trace and approve the result to pin it. Scenario Lab calculates the effect of changes in unit price and volume without altering your data.

Excel import supports standard .xlsx workbooks with one to eight worksheets. Use the first row for headers. Excel date serials remain numeric and formulas use their saved values. Save date columns as ISO text or CSV when using time-series analytics. Settings can trim cell whitespace at import. The SQL editor validates read-only queries through the same SQLite policy used by the planner.
