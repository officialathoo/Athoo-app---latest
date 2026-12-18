const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

// Expo SDK 54's CLI expects writable-stream extraction. Pass its input
// explicitly to the locked tar 8 package in the isolated Android builder.
if (process.env.EAS_BUILD_PLATFORM === "android" || process.env.ATHOO_ANDROID_LOCAL_BUILD === "1") {
  const cli = createRequire(require.resolve("expo/package.json")).resolve("@expo/cli/package.json");
  const target = path.join(path.dirname(cli), "build/src/utils/npm.js");
  const source = fs.readFileSync(target, "utf8");
  const before = "await pipeline(stream, transformStream, (0, _tar().extract)({";
  const after = "await (0, _tar().extract)({\n        input: stream.pipe(transformStream),";
  if (!source.includes(after)) {
    assert.ok(source.includes(before) && source.includes("}, fileList));"));
    fs.writeFileSync(target, source.replace(before, after).replace("}, fileList));", "}, fileList);"));
  }
}
