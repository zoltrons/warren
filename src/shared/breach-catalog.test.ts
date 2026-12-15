import assert from "node:assert/strict";
import { test } from "node:test";
import { onDomain, parseCatalog } from "./breach-catalog.ts";

const entry = (over: Record<string, unknown>) => ({
  Name: "Adobe", Title: "Adobe", Domain: "adobe.com", BreachDate: "2013-10-04", IsVerified: true, IsFabricated: false,
  IsSpamList: false, DataClasses: ["Email addresses", "Passwords"], ...over,
});

test("keeps verified breaches with a domain and leaked passwords", () => {
  const list = parseCatalog([
    entry({}),
    entry({ Domain: "" }),
    entry({ DataClasses: ["Email addresses"] }),
    entry({ IsVerified: false }),
    entry({ IsFabricated: true }),
    entry({ IsSpamList: true }),
    entry({ BreachDate: "yesterday" }),
    entry({ Domain: "Bad Domain!" }),
  ]);
  assert.deepEqual(list, [{ domain: "adobe.com", date: "2013-10-04", title: "Adobe" }]);
  assert.throws(() => parseCatalog({}));
});

test("a breached domain covers its subdomains, not look-alikes", () => {
  assert.ok(onDomain("adobe.com", "adobe.com"));
  assert.ok(onDomain("account.adobe.com", "adobe.com"));
  assert.ok(!onDomain("notadobe.com", "adobe.com"));
});
