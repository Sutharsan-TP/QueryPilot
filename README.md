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

### Optional Gemini planner

Create a Google AI Studio key in a project with Cloud Billing disabled and confirm the project has free-tier access. A Gemini inference key cannot verify billing status. QueryPilot requires both GEMINI_API_KEY and QUERYPILOT_GEMINI_FREE_PROJECT=1 before enabling Gemini. Set these in the environment that launches QueryPilot. Keep the key out of project exports, chat and Git.

Select Gemini under Settings → Planner. Offline rules run first. If a question needs Gemini, the adapter sends the question and table/column names and types to Google. Do not paste private data into the question. SQL validation, execution, and result rows remain local. A missing key, provider failure or exhausted quota falls back to Offline rules. If Offline rules cannot answer, rewrite the question or use the metric editor.

To have QueryPilot take a local action, select **Pin successful result to Reports** before running a question. The app validates and executes the query and pins the result only after success. Uploaded data stays read-only.

### Local CSV-to-report command

Open Workflows → CSV to report, select a current CSV and optionally an earlier CSV, then ask an analysis question. In Offline mode, try "Count rows in report_data" or "Total amount in report_data" if the CSV has an amount column. Selecting Gemini lets the planner propose SQL for other wording under the same rules as regular queries. The results stay local. Saving another draft asks before overwriting your existing draft. Pin the draft in Reports when ready.

Local clients can discover commands with GET /api/commands and invoke them with POST /api/commands on the QueryPilot loopback address. Send JSON with command set to csv_to_report, question, planner (offline or gemini), and current (an object with name and base64 data). Optionally add baseline in the same file format. The response includes command steps, the resulting draft, and the earlier result when requested. QueryPilot compares scalar results or grouped numeric results in its Workflows screen. Clients can use the same result contract in their own interface.

The command never changes the active dataset or project. Staged files are discarded after execution. To replace active data, use the separate Data import and confirm the app's replacement review. The command is available to local clients and does not publish an MCP server or web deployment.

### Agent Panel and comparison demo

Open **Agent**, select **Use demo CSVs**, then choose **Prepare plan** and **Approve and run**. The demo compares revenue by region and prepares a report draft with the largest changes. Open the draft in Reports to inspect or pin it. For your own comparison, choose an earlier and a current CSV. The files must total 12 MB or less. A comparable result has up to 100 unique groups or one overall value per period.

The panel supports Offline, Ollama and Gemini. Start Ollama locally and run `ollama pull qwen2.5-coder:1.5b` if needed. For Gemini, use the billing-disabled project configuration above. Each planner request includes the available comparison command, shared column names and numeric capabilities, and your question. Keep sensitive values out of the question. Input rows, results, and SQL execution stay local. If the selected model is unavailable or produces an invalid command, supported Offline wording still works.

The plan request returns a temporary plan ID and the exact metric to review. The execution request accepts that ID and the same files, then validates the calculation against both staged databases. IDs expire after ten minutes and are used once. Cancel stops the panel from saving a draft. If a planner or local calculation is already running, that bounded operation may finish in the background. Staging never overwrites the input files or changes the active dataset. Replacing an existing draft prompts for confirmation. Active data replacement remains a separate, confirmed import.

Local clients can discover `plan_csv_comparison` and `run_csv_comparison` through `GET /api/commands`. Both accept JSON through `POST /api/commands`. Request `stream: true` on execution for newline-delimited progress and the final result. The browser owns draft storage. The command interface has no file-editing or source replacement action.

### Agent workspace actions

Open **Agent → Workspace actions**, choose Gemini or Ollama, and describe one action. Review the exact action and approve before it runs. Try “profile sales,” “run my saved workflow,” “chart revenue by region and add it to Canvas,” or “simulate 500 price and 1000 units with a 10% price increase and a 5% volume decrease.” The agent can open or create projects, profile tables, run read-only questions, preview or pin charts, rerun saved questions and analyst workflows, and calculate revenue scenarios.

The planner receives command descriptions, the question, active schema, and a limited list of project and saved-question titles. Avoid putting private records in labels or prompts. Query results stay local. Publication appends a chart without overwriting an existing item. The agent has no file write, deletion, or dataset replacement command. A project switch explicitly discloses that it may switch the active dataset.

Save an approved comparison with **Save as recipe**. In the same project, pick the recipe and select a new earlier and current CSV. **Prepare plan** rechecks the saved calculation against both files without calling Gemini or Ollama. Review the calculation and draft or publication destination, then approve the new run. Recipes store the calculation, title, and destination, without storing input files or results.

### Developer Mode

Set QUERYPILOT_DEV_ROOT to the absolute path of your local QueryPilot Git checkout before starting QueryPilot. Open Settings → Developer Mode. Select a source file and line range, describe a small change, and review its unified diff. Applying the diff needs explicit approval. The plan expires after ten minutes and any intervening file change invalidates it. Changes to bundled application assets require rebuilding the installer to appear in the installed app.

Use Ollama to keep the selected code local. Gemini requires the existing free-project configuration and an explicit checkbox allowing the selected lines, filename, and request to be sent. Syntax checks require a separate approval. The current tools parse Python syntax or run the fixed Node syntax check. Developer Mode edits an allowlisted existing file and gives the model no shell, arbitrary path access, test execution, Git push, or deployment command.

In Developer Mode, use **Preview model context** before sending anything. The panel shows the selected code, request, system instructions, response schema, and an approximate input token estimate. The estimate is a local heuristic, not a provider token count. If you change the file, selected lines, request, or model after preview, QueryPilot requires a new preview. The latest Developer Mode edit per file can be reversed after app restarts using **Review undo**. Review the reverse diff and approve it. Undo refuses to overwrite a file changed since the edit.

In Developer Mode, expand **Multi-file edit and static preview** to select two to four files with one line range each. Review the combined context, request a proposal, and inspect the combined diff. **Open static local preview** renders proposed HTML and CSS without running the app's JavaScript or accessing project data. **Approve all file edits** writes the reviewed changes only after rechecking the selected files. An apply failure attempts to roll back writes already made and names any files requiring manual recovery. After applying, review and approve syntax checks separately in the single-file controls.

### Interactive style preview, persistent source recovery, and sequences

The Developer Mode preview adds interactive sample controls for testing layout, keyboard focus and native control states. Your proposed HTML and CSS are rendered in a sandbox. The app's JavaScript, Python backend, network access, and project datasets are excluded. Use the separately approved checks for code changes.

The latest approved change per checkout and file can be undone after a restart. Recovery stores the original source locally in the QueryPilot user profile and checks the reviewed revision before restoring. Removing the profile recovery data removes this undo option.

In Agent → Workspace actions, select **Plan two or three steps** and ask for a sequence such as profiling the sales table and then charting revenue by region. Review the plan, open step approvals, then approve each step separately. This first sequence supports table profiles, charts, and revenue scenarios within one project. Stopping prevents remaining steps. Approved charts have individual undo in Agent activity.

After the last approved step of a workspace sequence, choose **Save workspace recipe**. In **Agent → Workspace recipes**, review it against the current dataset and approve each step again. The recipe stores only the approved table and column references, chart settings, and scenario inputs. It does not save query rows, dataset IDs, or model output. Replay requires no model call. Replacing a recipe with the same name requires confirmation.


### Evidence stories, dataset scenarios and workflow checks

In Reports, open **Evidence story** to generate a local summary from your pinned results. Each finding links to the saved values and, when available, its SQL. Download HTML creates a standalone local document containing the displayed evidence after confirmation.

In Scenario Lab, select **Use the active dataset** to derive baseline price and volume from a revenue total and units total, or count each row as one unit. Adjust scenarios A and B with the sliders or numeric inputs. Source queries are read-only.

Workspace sequences can also run saved Library questions, including saved joins that pass their duplicate check, and the saved analyst workflow. A CSV comparison or its recipe can trim whitespace in both staged copies. In Developer Mode, review and separately approve syntax checks on a multi-file proposal before applying it. These checks parse proposed source without running it or overwriting the checkout.

### Workflow Builder and isolated runtime preview

Open **Workflows → Workflow builder** to add up to ten steps and connect them with **Run after** dependencies. Save named graphs per project or open the run review directly. QueryPilot rejects cycles and missing dependencies and shows the resolved order. Each step needs its own approval. Steps share the active dataset. Connections determine order and do not pass SQL result rows into another step. Supported steps include profiles, charts, saved questions, the saved analyst workflow and scenarios.

Developer Mode's **Review isolated runtime preview** is available for a reviewed single-file or multi-file proposal. It requires a local Docker engine and the local preview image. Build the image once from the repository root in PowerShell:

    Get-Content preview.Dockerfile -Raw | docker build -t querypilot-preview:local -

Building the image may download Python and Chromium dependencies. Running a preview never pulls an image. After approval, QueryPilot stages only runtime source files, starts the proposed Python server in a disposable container, checks its synthetic retail dataset route, and uses headless Chromium to mount and capture Analytics using the proposed JavaScript. The container has no external network, no host credentials, no host dataset, and a read-only staged source mount. The result is a screenshot and startup check, with no changes applied to your checkout. For an HTML/CSS-only preview use the existing interactive style preview.

### Windows update checks

The packaged Windows updater uses the operating system's HTTPS client to check the public GitHub release and download the installer. It verifies the installer SHA-256 before offering setup. Settings always shows the installed version and links directly to GitHub Releases. If an older installation cannot check for updates, close it and run the current installer over the existing installation.


### Gemini key in Windows Settings

Open **Settings → Gemini API key** in the Windows app. Paste a Google AI Studio key from a project with Cloud Billing disabled, confirm the billing setting, and choose **Save and enable Gemini**. Windows protects the saved key for the current Windows account. Saving does not contact Google. QueryPilot cannot inspect the project's billing status from the key, so keep billing disabled on that project.

The saved key takes precedence over the environment configuration. Removing it leaves any launch-environment key in effect. The browser edition continues to use environment configuration. Gemini is optional and unavailable requests fall back to Offline rules. Dataset rows stay local. Gemini receives the authenticated request and the prompt and context needed for the selected action.
