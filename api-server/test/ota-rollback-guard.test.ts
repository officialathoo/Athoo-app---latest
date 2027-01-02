import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error JS operational guard intentionally has no declaration file
import { validateRollbackTarget } from "../../scripts/tools/validate-ota-rollback.mjs";

function fixture() {
  const branchId = "11111111-1111-4111-8111-111111111111";
  const targetGroup = "22222222-2222-4222-8222-222222222222";
  const targetCommit = "a".repeat(40);
  return {
    targetGroup, targetCommit,
    channel: { currentPage: { name: "production", isPaused: false, updateBranches: [{ id: branchId, name: "production" }], branchMapping: JSON.stringify({ data: [{ branchId, branchMappingLogic: "true" }], version: 0 }) } },
    history: { currentPage: [{ group: targetGroup, runtimeVersion: "2.2.0", isRollBackToEmbedded: false }] },
    target: [{ id: "33333333-3333-4333-8333-333333333333", group: targetGroup, branch: "production", runtimeVersion: "2.2.0", platform: "android", gitCommitHash: targetCommit, isRollBackToEmbedded: false }],
  };
}
test("rollback accepts only a compatible reviewed production Android update", () => {
  const valid = fixture();
  assert.equal(validateRollbackTarget(valid).commit, valid.targetCommit);
  const wrong = [
    { ...valid, targetGroup: "not-a-group" },
    { ...valid, targetCommit: "b".repeat(40) },
    { ...valid, history: { currentPage: [] } },
    { ...valid, target: [{ ...valid.target[0], runtimeVersion: "2.1.0" }] },
    { ...valid, target: [{ ...valid.target[0], platform: "ios" }] },
    { ...valid, target: [{ ...valid.target[0], branch: "preview" }] },
    { ...valid, channel: { currentPage: { ...valid.channel.currentPage, isPaused: true } } },
    { ...valid, channel: { currentPage: { ...valid.channel.currentPage, branchMapping: "{}" } } },
  ];
  for (const input of wrong) assert.throws(() => validateRollbackTarget(input));
});
