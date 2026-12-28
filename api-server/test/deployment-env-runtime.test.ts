import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const validator = fileURLToPath(new URL("../../scripts/tools/validate-environment.mjs", import.meta.url));
const execute = (args: string[]) => spawnSync(process.execPath, [validator, ...args], { encoding: "utf8", env: {}, timeout: 10_000 });

test("Render process configuration validates actual environment, including pnpm argument separator", () => {
  for (const args of [["--process"], ["--", "--process"]]) {
    const result = execute(args);
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stderr);
    assert.equal(output.file, "process.env");
    assert.equal(output.valid, false);
    assert.ok(output.errors.includes("DATABASE_URL is required"));
    assert.doesNotMatch(result.stderr, /Environment file not found/);
  }
});

test("ambiguous environment modes fail with usage rather than treating options as files", () => {
  for (const args of [["--unknown"], ["--process", "unexpected.env"]]) {
    const result = execute(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.doesNotMatch(result.stderr, /Environment file not found/);
  }
});

test("invalid environment file reports line number without credential contents", () => {
  const folder = mkdtempSync(join(tmpdir(), "athoo-env-validation-"));
  try {
    const file = join(folder, "invalid.env");
    const marker = "synthetic-credential-not-for-output";
    writeFileSync(file, `# fixture\nexport JWT_SECRET=${marker}\n`);
    const result = execute([file]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid environment line 2/);
    assert.ok(!result.stderr.includes(marker));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
