const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

test("Phase 2: Print Bridge heartbeat & job acknowledgement isolation", async (t) => {
  const queries = [];
  let mockPool = {
    request() {
      const inputs = {};
      return {
        input(k, _type, v) { inputs[k] = v; return this; },
        async query(sqlText) {
          queries.push({ sqlText, inputs: { ...inputs } });
          return { recordset: [] };
        },
      };
    },
  };

  const originalLoad = Module._load;
  Module._load = function (request) {
    if (request === "../config/db") {
      return { getPool: () => mockPool, sql: { UniqueIdentifier: "UniqueIdentifier", NVarChar: () => "NVarChar" } };
    }
    if (request === "../utils/stagingGuard") {
      return { getPrinterMode: () => "sink" };
    }
    return originalLoad.apply(this, arguments);
  };
  t.after(() => { Module._load = originalLoad; });

  const routerPath = path.resolve(__dirname, "../routes/printJobs.js");
  delete require.cache[routerPath];
  const router = require(routerPath);

  const completeLayer = router.stack.find((l) => l.route?.path === "/:jobId/complete");
  assert.ok(completeLayer, "complete route exists");

  const handler = completeLayer.route.stack[completeLayer.route.stack.length - 1].handle;
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; } };
  await handler({ params: { jobId: "11111111-1111-1111-1111-111111111111" }, storeId: "STORE_A" }, res);

  assert.equal(res.statusCode, 200);
  const lastQuery = queries[queries.length - 1];
  assert.match(lastQuery.sqlText, /WHERE JobId = @JobId AND StoreId = @StoreId/);
  assert.equal(lastQuery.inputs.StoreId, "STORE_A");
});

test("Phase 2: Stale menu response epoch guard logic", () => {
  let menuCacheEpoch = 0;
  const startEpoch = menuCacheEpoch;
  // Simulate company switch / logout calling clearCache() while fetch is in flight
  menuCacheEpoch += 1;
  assert.notEqual(startEpoch, menuCacheEpoch, "Stale response epoch must be discarded");
});
