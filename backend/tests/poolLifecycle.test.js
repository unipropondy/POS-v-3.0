const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

test("Phase 1: DB pool lifecycle, concurrency safety, protection, and metrics", async (t) => {
  let poolConstructCount = 0;
  const mockPoolsByDb = new Map();

  class MockConnectionPool {
    constructor(cfg) {
      this.cfg = cfg;
      this.database = cfg.database;
      this.connected = false;
      this.closed = false;
      this._borrowed = 0;
      this._free = 1;
      this._pendingAcquires = 0;
      this._pendingCreates = 0;
      this.pool = {
        numUsed: () => this._borrowed,
        numFree: () => this._free,
        numPendingAcquires: () => this._pendingAcquires,
        numPendingCreates: () => this._pendingCreates,
      };
      poolConstructCount += 1;
      mockPoolsByDb.set(String(this.database).toUpperCase(), this);
    }
    on() {}
    async connect() {
      await new Promise((r) => setTimeout(r, 10));
      this.connected = true;
      return this;
    }
    async close() {
      await new Promise((r) => setTimeout(r, 15));
      this.connected = false;
      this.closed = true;
    }
    request() {
      return {
        input() { return this; },
        async query() { return { recordset: [] }; },
      };
    }
  }

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "mssql") {
      return { ConnectionPool: MockConnectionPool };
    }
    if (request === "../utils/stagingGuard") {
      return {
        validateStagingEnv: () => ({ dbName: "DEFAULT_POS", dbServer: "localhost", dbPort: 1433 }),
        assertAllowedDatabaseTarget: () => {},
        isRuntimeDdlAllowed: () => false,
        getStagingTenantMap: () => ({}),
      };
    }
    return originalLoad.apply(this, arguments);
  };

  t.after(() => {
    Module._load = originalLoad;
  });

  const dbPath = path.resolve(__dirname, "../config/db.js");
  delete require.cache[dbPath];
  const db = require(dbPath);

  t.after(() => {
    db.stopPoolCleanupTimer();
  });

  assert.equal(db.dbConfig.pool.max, 50);
  assert.equal(db.dbConfig.pool.min, 0);
  assert.equal(db.dbConfig.pool.idleTimeoutMillis, 30000);
  assert.equal(db.dbConfig.connectionTimeout, 30000);
  assert.equal(db.dbConfig.requestTimeout, 30000);

  // Concurrent requests for same tenant reuse one pool
  const [p1, p2, p3] = await Promise.all([
    db.getPoolForDatabase("TENANT_A"),
    db.getPoolForDatabase("TENANT_A"),
    db.getPoolForDatabase("TENANT_A"),
  ]);
  assert.equal(p1, p2);
  assert.equal(p2, p3);

  // Different tenants remain isolated
  const pB = await db.getPoolForDatabase("TENANT_B");
  assert.notEqual(p1, pB);

  // Active borrowed connection prevents eviction
  p1._borrowed = 1;
  await new Promise((r) => setTimeout(r, 30));
  const evictedActive = await db.evictIdlePools(10);
  assert.equal(evictedActive, 1); // TENANT_B evicted, TENANT_A preserved
  assert.equal(p1.closed, false);
  assert.equal(pB.closed, true);

  // Release borrowed connection -> TENANT_A can now be evicted
  p1._borrowed = 0;
  await new Promise((r) => setTimeout(r, 20));
  const evictedIdle = await db.evictIdlePools(10);
  assert.equal(evictedIdle, 1);
  assert.equal(p1.closed, true);

  // Protected pools (DEFAULT_POS, UNIPRO) are never evicted
  await db.getPoolForDatabase("DEFAULT_POS");
  await db.getPoolForDatabase("UNIPRO");
  await new Promise((r) => setTimeout(r, 20));
  const evictedProtected = await db.evictIdlePools(10);
  assert.equal(evictedProtected, 0);

  // Evicted pool is recreated cleanly on next request
  const pA2 = await db.getPoolForDatabase("TENANT_A");
  assert.notEqual(pA2, p1);
  assert.equal(pA2.connected, true);

  const metrics = db.getPoolMetrics();
  assert.ok(metrics.totalCachedPools >= 3);
  assert.ok(metrics.poolCreations >= 4);
  assert.equal(metrics.poolEvictions, 2);
  assert.ok(metrics.memoryRssMb > 0);
});
