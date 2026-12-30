import assert from "node:assert/strict";
import test from "node:test";
import { parseManualCommissionPayment } from "../src/domain/manualFinance.ts";
import { projectCashMovements } from "../src/domain/cashProjection.ts";

test("manual commission requires exact amount and a stable, unambiguous reference", () => {
  assert.deepEqual(parseManualCommissionPayment({amount:500,paymentReference:"ABC-123"},undefined),{amount:500,reference:"ABC-123"});
  assert.deepEqual(parseManualCommissionPayment({amount:" 42 "},"key-1"),{amount:42,reference:"key-1"});
  for(const [body,key] of [[{amount:true,paymentReference:"a"},undefined],[{amount:[]}, "a"],[{amount:1.5}, "a"],[{amount:2147483648},"a"],[{amount:100},undefined],[{amount:100,paymentReference:"a"},"b"],[{amount:"1e3"},"a"],[{amount:100},["a"]]] as const) assert.equal(parseManualCommissionPayment(body,key),null);
});
test("cash projection keeps exact balanced integer rupees beyond JS safe integer and excludes unknown groups", () => {
  const report=projectCashMovements([
    {entryType:"commission_received",amount:"9007199254740993",entries:7},
    {entryType:"provider_withdrawal",amount:"100",entries:2},
    {entryType:"customer_refund",amount:"20",entries:1},
    {entryType:"subscription_received",amount:"5",entries:1},
    {entryType:"customer_promo_reimbursement",amount:"50",entries:1},
    {entryType:"unknown",amount:"77",entries:1},
  ]);
  assert.equal(report.debitTotal,"9007199254741168");
  assert.equal(report.creditTotal,report.debitTotal);
  assert.equal(report.excludedEntries,1);assert.equal(report.entries,12);
  assert.deepEqual(report.accounts.find(a=>a.account==="recorded_cash"),{account:"recorded_cash",debit:"9007199254740998",credit:"170"});
  assert.equal(report.accounts.reduce((n,a)=>n+BigInt(a.debit),0n).toString(),report.debitTotal);
  assert.equal(report.accounts.reduce((n,a)=>n+BigInt(a.credit),0n).toString(),report.creditTotal);
});
