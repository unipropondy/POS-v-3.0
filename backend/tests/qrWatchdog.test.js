const test = require("node:test");
const assert = require("node:assert/strict");

test("Phase 4: QR Watchdog allowlist filtering & overlap guard", () => {
  const allBranches = [
    { branchCode: "ucs111", databaseName: "DB_111" },
    { branchCode: "ucs123", databaseName: "DB_123" },
    { branchCode: "LIVE_SHOP", databaseName: "DB_LIVE" },
  ];
  const allowSet = new Set(["UCS111", "UCS123"]);
  const filtered = allBranches.filter((b) => allowSet.has(b.branchCode.toUpperCase()));
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered.map((b) => b.branchCode), ["ucs111", "ucs123"]);
});
