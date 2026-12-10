# Independent QueryPilot evaluation

The synthetic dataset links four crews to eight work orders by `crew_id`. The 15 labelled questions cover counting, aggregation, filtering, grouping, a two-table join, clarification, and write rejection.

## Results

The source at `effaa7e` passed all 44 bundled questions, 12 read-only policy checks, and 13 workflow checks. Median latency was 1.67 ms and p95 was 2.82 ms across the 35 bundled questions that returned rows.

The independent suite passed all 10 offline questions, including the new exact-match filter and grouped sum cases. Median latency was 1.34 ms and p95 was 4.38 ms across all 10 offline workflows. No executed cases failed. Both runs measured each question once in-process, excluding dataset import.

Five hosted cases (Q09–Q13) were blocked because `OPENAI_API_KEY` and `QUERYPILOT_MODEL` were unset. They cover filtering, grouping, a join, a date-range question, and an empty result. All five reference queries passed read-only validation and returned the labelled rows. Hosted planner correctness and latency remain unmeasured.

## PBL demo

Upload both files from `fixtures/` and select Offline. Ask **How many rows?** QueryPilot offers the two tables and pauses before SQL execution. Select **Count rows in work_orders** to show the validated query and the result of **8**.

## Reproduce the results

Run these commands from the repository root.

```powershell
python -B benchmark.py
python -B evaluation/evaluate.py --json evaluation-results.json
```

When both model settings are present, the runner uses the hosted planner for Q09–Q13. The JSON includes expected and actual rows or workflow outcomes, per-case latency, and any blocked cases. Reference SQL checks have their own results.
