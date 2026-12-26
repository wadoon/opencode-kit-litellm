import { test } from "node:test";
import assert from "node:assert/strict";
import { formatKeyBudget, formatAccountBudget } from "../dist/format.js";

test("key budget line rounds and includes remaining", () => {
  assert.equal(
    formatKeyBudget({ currency: "USD", key: { spend: 0.263881035, max: 1, remaining: 0.736118965 } }),
    "key 0.26 / 1.00 USD · 0.74 left",
  );
  assert.equal(
    formatKeyBudget({ key: { spend: 0, max: 5, remaining: 5 } }),
    "key 0.00 / 5.00 · 5.00 left",
  );
  assert.equal(formatKeyBudget({ currency: "USD" }), undefined);
});

test("account budget line includes reset date when present", () => {
  assert.equal(
    formatAccountBudget({
      currency: "USD",
      account: { spend: 0, max: 5, remaining: 5, resetAt: "2027-01-01T00:00:00Z" },
    }),
    "account 0.00 / 5.00 USD · resets 2027-01-01",
  );
  assert.equal(
    formatAccountBudget({ account: { spend: 1.234, max: 4, remaining: 2.766 } }),
    "account 1.23 / 4.00",
  );
  assert.equal(formatAccountBudget({}), undefined);
});
