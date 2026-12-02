// The app's level test asks the website's questions: mobile/lib/levelTestBank.ts
// is generated from level-test-bank/*.js by mobile/scripts/sync-level-test-bank.js.
// This fails while the two differ - run that script after changing a pool.
//
// Run: node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { build, OUT } = require("../mobile/scripts/sync-level-test-bank.js");

test("the app's level test bank matches the website's pools", () => {
  const onDisk = fs.readFileSync(OUT, "utf8");
  assert.ok(onDisk === build(), "mobile/lib/levelTestBank.ts is out of date: run node mobile/scripts/sync-level-test-bank.js");
});
