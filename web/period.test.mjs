import {strict as assert} from "node:assert";
import {test} from "node:test";
import {canCompare, comparePeriods} from "./period.mjs";

const grouped = (rows) => ({columns: ["region", "total"], rows, truncated: false});

test("compares changed, added, removed, zero and missing groups", () => {
  const old = grouped([["East", 100], ["West", 30], ["Zero", 0], ["Missing", null]]);
  const current = grouped([["East", 120], ["South", 100], ["Zero", 20], ["Missing", 40]]);
  assert.deepEqual(comparePeriods(old, current), [
    ["East", 100, 120, 20, 20, "Changed"],
    ["West", 30, null, null, null, "Removed"],
    ["Zero", 0, 20, 20, null, "Changed"],
    ["Missing", null, 40, null, null, "Missing value"],
    ["South", null, 100, null, null, "Added"],
  ]);
});

test("supports scalar results and rejects mismatched or incomplete results", () => {
  const scalar = (value) => ({columns: ["revenue"], rows: [[value]], truncated: false});
  assert.deepEqual(comparePeriods(scalar(100), scalar(80)), [["revenue", 100, 80, -20, -20, "Changed"]]);
  assert.throws(() => comparePeriods(scalar(100), grouped([["East", 80]])));
  assert.equal(canCompare({...scalar(100), truncated: true}), false);
  assert.equal(canCompare(grouped([["East", 1], ["East", 2]])), false);
});
