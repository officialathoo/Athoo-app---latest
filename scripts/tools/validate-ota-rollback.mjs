// Pure guard: no provider calls or writes. Feed it exact JSON captured by the
// pinned EAS CLI in the manually approved rollback workflow.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sha = /^[a-f0-9]{40}$/i;
export function validateRollbackTarget({ channel, history, target, targetGroup, targetCommit }) {
  if (!uuid.test(targetGroup) || !sha.test(targetCommit)) throw Error("Invalid rollback identity");
  const page = channel?.currentPage;
  const branches = page?.updateBranches;
  if (page?.name !== "production" || page.isPaused === true || !Array.isArray(branches) || branches.length !== 1) throw Error("Production channel must be active and linked to exactly one branch");
  const branch = branches[0];
  if (branch.name !== "production" || !uuid.test(branch.id || "")) throw Error("Unexpected production branch");
  let mapping;
  try { mapping = JSON.parse(page.branchMapping); } catch { throw Error("Cannot verify channel routing"); }
  if (mapping?.data?.length !== 1 || mapping.data[0].branchId !== branch.id || mapping.data[0].branchMappingLogic !== "true") throw Error("Channel has nontrivial routing; manual review required");
  const eligible = history?.currentPage;
  if (!Array.isArray(eligible) || !eligible.some(group => group.group === targetGroup && group.runtimeVersion === "2.2.0" && !group.isRollBackToEmbedded)) throw Error("Target group is not in the verified production Android release history");
  if (!Array.isArray(target)) throw Error("Target update metadata unavailable");
  const android = target.filter(update => update.platform === "android");
  if (android.length !== 1) throw Error("Target must have exactly one Android update");
  const update = android[0];
  if (update.group !== targetGroup || update.branch !== branch.name || update.runtimeVersion !== "2.2.0" || update.gitCommitHash !== targetCommit || update.isRollBackToEmbedded || !uuid.test(update.id)) throw Error("Target Android runtime, branch or commit does not match the reviewed release");
  return { group: targetGroup, id: update.id, branch: branch.name, runtimeVersion: update.runtimeVersion, commit: targetCommit };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [channelPath, historyPath, targetPath] = process.argv.slice(2);
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  const verified = validateRollbackTarget({ channel: read(channelPath), history: read(historyPath), target: read(targetPath), targetGroup: process.env.TARGET_GROUP, targetCommit: process.env.TARGET_COMMIT });
  console.log("Eligible rollback target:", JSON.stringify(verified));
}
