import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (file: string) => readFileSync(new URL("../src/" + file, import.meta.url), "utf8");

test("all four reviewed payment types require ledger insertion within the source transaction", () => {
  for (const file of ["routes/payments.ts", "routes/withdrawals.ts", "routes/refunds.ts", "lib/subscriptionRequests.ts"]) {
    const source = read(file);
    assert.match(source, /db\.transaction\(async \(tx\)/);
    assert.match(source, /recordFinanceLedgerEntry\(tx,/);
  }
  assert.match(read("lib/financeLedger.ts"), /if \(inserted\.length !== 1\) throw new FinanceLedgerConflictError/);
});

test("finance reconciliation is permissioned, bounded and read-only", () => {
  assert.match(read("routes/payments.ts"), /adminRouter\.get\("\/reconciliation", requirePermission\("finance.read"\)/);
  const service = read("lib/financeReconciliation.ts");
  assert.match(service, /SET TRANSACTION READ ONLY/);
  assert.match(service, /SET LOCAL statement_timeout = '5000ms'/);
  assert.match(service, /last\.getTime\(\) - first\.getTime\(\) > 30 \* 86400000/);
  assert.match(service, /GROUP BY s.kind ORDER BY s.kind/);
});
