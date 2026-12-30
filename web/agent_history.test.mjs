import assert from "node:assert/strict";
import test from "node:test";
import {agentPatchApplied, undoAgentPatch, workspaceRecipeSteps, workflowOrder} from "./agent_history.mjs";

test("undo only removes the unchanged chart added by the agent", () => {
  const chart = {id:"agent-chart",title:"Original"};
  const newer = {id:"newer-chart",title:"Keep this"};
  const patch = {kind:"append-chart",id:chart.id,after:JSON.stringify(chart)};
  const current = JSON.stringify([newer,chart]);
  assert.equal(agentPatchApplied(patch,current),true);
  assert.deepEqual(JSON.parse(undoAgentPatch(patch,current)),[newer]);
  assert.throws(() => undoAgentPatch(patch,JSON.stringify([{...chart,title:"User edited"}])),/edited/);
  assert.equal(agentPatchApplied(patch,JSON.stringify([newer])),false);
});

test("draft recovery restores the exact previous draft only if the new draft remains unchanged", () => {
  const patch = {kind:"draft",before:'{"title":"Old draft"}',after:'{"title":"Agent draft"}'};
  assert.equal(undoAgentPatch(patch,patch.after),patch.before);
  assert.equal(undoAgentPatch({...patch,before:null},patch.after),null);
  assert.throws(() => undoAgentPatch(patch,'{"title":"Later draft"}'),/changed/);
  assert.equal(agentPatchApplied(patch,null),false);
});

test("workspace recipes retain only supported actions and reusable arguments", () => {
  const saved = workspaceRecipeSteps([
    {action:"create_chart", args:{target:"sales",group:"region",operation:"sum",
      measure:"revenue",chart:"bar",destination:"publish",rows:[["private",123]],dataset:"old"}},
    {action:"simulate_revenue", args:{price:5,units:20,price_change:10,volume_change:-5}},
  ]);
  assert.equal(saved[0].section,"Analytics");
  assert.equal(saved[0].args.destination,"publish");
  assert.equal(saved[1].args.volume_change,-5);
  assert.ok(!JSON.stringify(saved).includes("private"));
  assert.ok(!JSON.stringify(saved).includes('"dataset"'));
  assert.throws(() => workspaceRecipeSteps([{action:"open_project",args:{}},saved[1]]),/Unsupported/);
  assert.throws(() => workspaceRecipeSteps([saved[0]]),/two or three/);
});


test("workflow graphs respect dependencies and reject broken edges and cycles", () => {
  const profile = {id:"profile", after:[], step:{action:"profile_table",args:{target:"sales"}}};
  const chart = {id:"chart", after:["profile"], step:{action:"create_chart",args:{target:"sales"}}};
  const learner = {id:"learner", after:["profile"], step:{action:"run_saved_workflow",args:{}}};
  assert.deepEqual(workflowOrder([chart,profile,learner]).map(node => node.id),["profile","chart","learner"]);
  assert.throws(() => workflowOrder([chart]),/missing step/);
  assert.throws(() => workflowOrder([chart,{...profile,after:["chart"]}]),/cycle/);
  assert.throws(() => workflowOrder([profile,profile]),/unique IDs/);
});
