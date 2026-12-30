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

// Recipes retain only reusable command arguments. Results, source rows and IDs stay out.
const REUSABLE_ARGUMENTS = {
  profile_table: ["target"],
  create_chart: ["target","operation","measure","group","chart","destination"],
  run_saved_question: ["target"],
  run_saved_workflow: [],
  simulate_revenue: ["price","units","price_change","volume_change"],
};

export function workspaceRecipeSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 3) {
    throw new Error("A workspace recipe needs two or three steps.");
  }
  return steps.map(sanitizeWorkspaceStep);
}

function sanitizeWorkspaceStep(step) {
    const names = Object.hasOwn(REUSABLE_ARGUMENTS, step?.action) && REUSABLE_ARGUMENTS[step.action];
    if (!names || !step.args || typeof step.args !== "object") throw new Error("Unsupported recipe action.");
    const args = {};
    for (const name of names) {
      const value = step.args[name];
      if (value === undefined) continue;
      if ((typeof value !== "string" || value.length > 600) && !Number.isFinite(value)) {
        throw new Error("Invalid recipe argument.");
      }
      args[name] = value;
    }
    const section = {profile_table:"Data",create_chart:"Analytics",simulate_revenue:"Scenarios",
      run_saved_question:"Library",run_saved_workflow:"Workflows"}[step.action];
    return {action:step.action,section,args};
}

export function workflowOrder(nodes) {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 10) {
    throw new Error("A workflow needs one to ten steps.");
  }
  const graph = new Map();
  for (const node of nodes) {
    if (!node || typeof node.id !== "string" || !node.id || graph.has(node.id) ||
        !Array.isArray(node.after) || new Set(node.after).size !== node.after.length) {
      throw new Error("Workflow nodes must have unique IDs and dependencies.");
    }
    graph.set(node.id,{id:node.id,after:[...node.after],step:sanitizeWorkspaceStep(node.step)});
  }
  for (const node of graph.values()) {
    if (node.after.some(id => id === node.id || !graph.has(id))) {
      throw new Error("A dependency points to a missing step or to itself.");
    }
  }
  const ready = new Set();
  const ordered = [];
  while (ordered.length < graph.size) {
    const node = [...graph.values()].find(item => !ready.has(item.id) && item.after.every(id => ready.has(id)));
    if (!node) throw new Error("The workflow contains a dependency cycle.");
    ready.add(node.id);
    ordered.push(node);
  }
  return ordered;
}
