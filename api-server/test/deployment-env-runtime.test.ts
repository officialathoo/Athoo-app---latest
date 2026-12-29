import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const validator = fileURLToPath(new URL("../../scripts/tools/validate-environment.mjs", import.meta.url));
const execute = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [validator, ...args], { encoding: "utf8", env, timeout: 10_000 });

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

test("paused uploads allow core startup without a scanner only with bypass off", () => {
  const base = { NODE_ENV: "production", UPLOAD_SCAN_MODE: "required", UPLOADS_TEMPORARILY_PAUSED: "true" };
  const paused = JSON.parse(execute(["--process"], { ...base, UPLOAD_SCANNER_TEMPORARY_BYPASS: "false" }).stderr);
  assert.ok(paused.warnings.some((v: string) => v.includes("full scanner certification remains blocked")));
  assert.ok(!paused.errors.some((v: string) => /UPLOAD_SCANNER_URL|UPLOAD_SCANNER_TOKEN/.test(v)));
  const conflict = JSON.parse(execute(["--process"], { ...base, UPLOAD_SCANNER_TEMPORARY_BYPASS: "true" }).stderr);
  assert.ok(conflict.errors.some((v: string) => v.includes("cannot be combined")));
  const open = JSON.parse(execute(["--process"], { ...base, UPLOADS_TEMPORARILY_PAUSED: "false" }).stderr);
  assert.ok(open.errors.some((v: string) => v.includes("UPLOAD_SCANNER_URL")));
  assert.ok(open.errors.some((v: string) => v.includes("UPLOAD_SCANNER_TOKEN")));
});
