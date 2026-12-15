import assert from "node:assert/strict";
import { test } from "node:test";
import { isProviderOwnHost, matchSsoProvider } from "./sso-detect.ts";

test("matchSsoProvider recognizes third-party sign-in labels and OAuth URLs without false positives", () => {
  assert.equal(matchSsoProvider("Sign in with Google"), "Google");
  assert.equal(matchSsoProvider("Continue with Apple"), "Apple");
  assert.equal(matchSsoProvider("Google ile giriş yap"), "Google");
  assert.equal(matchSsoProvider("Log in with GitHub"), "GitHub");
  assert.equal(matchSsoProvider("Continue with Microsoft"), "Microsoft");
  assert.equal(matchSsoProvider("", "https://accounts.google.com/o/oauth2/v2/auth?client_id=1"), "Google");
  assert.equal(matchSsoProvider("", "https://github.com/login/oauth/authorize?client_id=1"), "GitHub");
  // Plain brand mentions and integration "Connect" buttons are ignored.
  assert.equal(matchSsoProvider("Download on Apple App Store"), undefined);
  assert.equal(matchSsoProvider("Follow us on GitHub"), undefined);
  assert.equal(matchSsoProvider("Connect GitHub"), undefined);
  assert.equal(matchSsoProvider("Connect GitHub", "https://github.com/login/oauth/authorize?client_id=1"), undefined);
  // Providers' own domains are excluded from SSO reminders.
  assert.equal(isProviderOwnHost("github.com", "GitHub"), true);
  assert.equal(isProviderOwnHost("accounts.google.com", "Google"), true);
  assert.equal(isProviderOwnHost("vercel.com", "GitHub"), false);
});
