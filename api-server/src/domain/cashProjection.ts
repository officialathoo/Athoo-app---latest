// Operational clearing classifications only. These are not bank balances,
// accrual revenue, opening balances or a durable general ledger.
const clearing: Record<string, { debit: string; credit: string }> = {
  commission_received: { debit: "recorded_cash", credit: "commission_clearing" },
  subscription_received: { debit: "recorded_cash", credit: "subscription_clearing" },
  provider_withdrawal: { debit: "provider_withdrawal_clearing", credit: "recorded_cash" },
  customer_refund: { debit: "customer_refund_clearing", credit: "recorded_cash" },
  customer_promo_reimbursement: { debit: "promo_reimbursement_clearing", credit: "recorded_cash" },
};
export type CashMovementTotal = { entryType: string; amount: string; entries: number };

export function projectCashMovements(groups: readonly CashMovementTotal[]) {
  const accounts = new Map<string, { debit: bigint; credit: bigint }>();
  let excludedEntries = 0;
  let entries = 0;
  let total = 0n;
  function post(account: string, debit: bigint, credit: bigint) {
    const balance = accounts.get(account) ?? { debit: 0n, credit: 0n };
    balance.debit += debit;
    balance.credit += credit;
    accounts.set(account, balance);
  }
  for (const group of groups) {
    const mapping = Object.hasOwn(clearing, group.entryType) ? clearing[group.entryType] : undefined;
    if (!mapping || !/^\d+$/.test(group.amount)) { excludedEntries += group.entries; continue; }
    const amount = BigInt(group.amount);
    post(mapping.debit, amount, 0n);
    post(mapping.credit, 0n, amount);
    total += amount;
    entries += group.entries;
  }
  return {
    kind: "recorded_cash_projection" as const, currency: "PKR", unit: "rupee",
    entries, excludedEntries, debitTotal: total.toString(), creditTotal: total.toString(),
    accounts: [...accounts].sort(([a],[b])=>a.localeCompare(b)).map(([account, value])=>({
      account, debit: value.debit.toString(), credit: value.credit.toString(),
    })),
  };
}
