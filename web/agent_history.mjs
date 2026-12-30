// These patches describe only a single agent write. Undo never restores an entire chart list.
export function undoAgentPatch(patch, value) {
  if (patch.kind === "draft") {
    if (value !== patch.after) throw new Error("The draft changed after this action. Nothing was undone.");
    return patch.before;
  }
  if (patch.kind === "append-chart") {
    const charts = JSON.parse(value || "[]");
    const chart = charts.find(item => item.id === patch.id);
    if (!chart || JSON.stringify(chart) !== patch.after) {
      throw new Error("The chart was removed or edited after this action. Nothing was undone.");
    }
    return JSON.stringify(charts.filter(item => item.id !== patch.id));
  }
  throw new Error("Undo is unavailable for this action.");
}

export function agentPatchApplied(patch, value) {
  try {
    undoAgentPatch(patch, value);
    return true;
  } catch {
    return false;
  }
}
