import assert from "node:assert/strict";
import test from "node:test";
import {agentPatchApplied, undoAgentPatch} from "./agent_history.mjs";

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
