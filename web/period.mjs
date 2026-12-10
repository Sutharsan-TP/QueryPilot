export function canCompare(result) {
  if (!result || result.truncated || result.rows.length > 100) return false;
  if (result.columns.length === 1) {
    return result.rows.length === 1 && isMetric(result.rows[0][0]);
  }
  return result.columns.length === 2
    && result.rows.every((row) => isMetric(row[1]))
    && new Set(result.rows.map(([label]) => label)).size === result.rows.length;
}

function isMetric(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value)
    && (!Number.isInteger(value) || Number.isSafeInteger(value)));
}

function valuesByLabel(result) {
  return new Map(result.columns.length === 1
    ? [[result.columns[0], result.rows[0][0]]]
    : result.rows);
}

export function comparePeriods(baseline, current) {
  if (!canCompare(baseline) || !canCompare(current)
      || JSON.stringify(baseline.columns) !== JSON.stringify(current.columns)) {
    throw new Error("The two periods must have matching result columns and comparable values.");
  }
  const before = valuesByLabel(baseline);
  const after = valuesByLabel(current);
  const keys = new Set([...before.keys(), ...after.keys()]);
  return Array.from(keys, (key) => {
    const previous = before.get(key);
    const next = after.get(key);
    const samePeriod = typeof previous === "number" && typeof next === "number";
    const validDelta = samePeriod && Number.isFinite(next - previous);
    const delta = validDelta ? next - previous : null;
    const percentage = validDelta && previous !== 0 ? 100 * (delta / Math.abs(previous)) : null;
    const status = !before.has(key) ? "Added" : !after.has(key) ? "Removed"
      : !validDelta ? "Missing value" : delta === 0 ? "Unchanged" : "Changed";
    return [key ?? "(blank)", previous ?? null, next ?? null, delta,
      Number.isFinite(percentage) ? percentage : null, status];
  });
}
