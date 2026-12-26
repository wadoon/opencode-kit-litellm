import type { GatewayBudget } from "./status.js";

function money(value: number): string {
  return value.toFixed(2);
}

/** `"key 0.26 / 1.00 USD · 0.74 left"`; undefined when the key has no budget. */
export function formatKeyBudget(budget: GatewayBudget): string | undefined {
  const key = budget.key;
  if (!key) return undefined;
  const currency = budget.currency ? ` ${budget.currency}` : "";
  return `key ${money(key.spend)} / ${money(key.max)}${currency} · ${money(key.remaining)} left`;
}

/** `"account 0.00 / 5.00 USD · resets 2027-01-01"`; undefined when unreported. */
export function formatAccountBudget(budget: GatewayBudget): string | undefined {
  const account = budget.account;
  if (!account) return undefined;
  const currency = budget.currency ? ` ${budget.currency}` : "";
  const reset = account.resetAt ? ` · resets ${account.resetAt.slice(0, 10)}` : "";
  return `account ${money(account.spend)} / ${money(account.max)}${currency}${reset}`;
}
