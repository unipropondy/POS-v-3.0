const assert = require("assert");
const Module = require("module");
const EventEmitter = require("events");
const path = require("path");

// ---------------------------------------------------------------------------
// Minimal offline mocks for mssql, express, jsonwebtoken, dotenv, etc.
// ---------------------------------------------------------------------------
function createMockSqlModule(stateStore) {
  class MockRequest {
    constructor(tx = null) {
      this.tx = tx;
      this.inputs = {};
    }
    input(name, typeOrVal, maybeVal) {
      this.inputs[name] = arguments.length === 3 ? maybeVal : typeOrVal;
      return this;
    }
    async query(sqlText) {
      const q = String(sqlText);
      if (stateStore.failOnQuery && stateStore.failOnQuery(q, this.inputs, this.tx)) {
        throw new Error(stateStore.failErrorMessage || "Injected SQL failure");
      }
      stateStore.queries.push({ sql: q, inputs: { ...this.inputs }, inTx: !!this.tx });

      // ApiIdempotencyKeys SELECT
      if (q.includes("FROM [dbo].[ApiIdempotencyKeys]")) {
        const key = `${this.inputs.TenantDb}|${this.inputs.Method}|${this.inputs.RoutePath}|${this.inputs.IdempotencyKey}`;
        const row = stateStore.idempotencyRows.get(key);
        return { recordset: row ? [{ ...row }] : [], rowsAffected: [row ? 1 : 0] };
      }
      // ApiIdempotencyKeys INSERT IN_PROGRESS
      if (q.includes("INSERT INTO [dbo].[ApiIdempotencyKeys]")) {
        const key = `${this.inputs.TenantDb}|${this.inputs.Method}|${this.inputs.RoutePath}|${this.inputs.IdempotencyKey}`;
        if (stateStore.idempotencyRows.has(key)) {
          const err = new Error("Violation of PRIMARY KEY constraint");
          err.number = 2627;
          throw err;
        }
        stateStore.idempotencyRows.set(key, {
          TenantDb: this.inputs.TenantDb,
          Method: this.inputs.Method,
          RoutePath: this.inputs.RoutePath,
          IdempotencyKey: this.inputs.IdempotencyKey,
          ActorScope: this.inputs.ActorScope,
          PayloadHash: this.inputs.PayloadHash,
          State: "IN_PROGRESS",
          OwnerToken: this.inputs.OwnerToken,
          StatusCode: null,
          ResponseBody: null,
        });
        return { recordset: [], rowsAffected: [1] };
      }
      // ApiIdempotencyKeys UPDATE from ROLLED_BACK -> IN_PROGRESS
      if (q.includes("SET [State] = 'IN_PROGRESS'")) {
        const key = `${this.inputs.TenantDb}|${this.inputs.Method}|${this.inputs.RoutePath}|${this.inputs.IdempotencyKey}`;
        const row = stateStore.idempotencyRows.get(key);
        if (row && row.State === "ROLLED_BACK") {
          row.State = "IN_PROGRESS";
          row.OwnerToken = this.inputs.OwnerToken;
          return { recordset: [], rowsAffected: [1] };
        }
        return { recordset: [], rowsAffected: [0] };
      }
      // ApiIdempotencyKeys UPDATE COMMITTED
      if (q.includes("SET [State] = 'COMMITTED'")) {
        const key = `${this.inputs.TenantDb}|${this.inputs.Method}|${this.inputs.RoutePath}|${this.inputs.IdempotencyKey}`;
        const row = stateStore.idempotencyRows.get(key);
        if (row && row.OwnerToken === this.inputs.OwnerToken && row.ActorScope === this.inputs.ActorScope && row.State === "IN_PROGRESS") {
          row.State = "COMMITTED";
          row.StatusCode = this.inputs.StatusCode;
          row.ResponseBody = this.inputs.ResponseBody;
          return { recordset: [], rowsAffected: [1] };
        }
        return { recordset: [], rowsAffected: [0] };
      }
      // ApiIdempotencyKeys UPDATE outcome (ROLLED_BACK / UNKNOWN)
      if (q.includes("UPDATE [dbo].[ApiIdempotencyKeys]") && q.includes("SET [State] = @State")) {
        const key = `${this.inputs.TenantDb}|${this.inputs.Method}|${this.inputs.RoutePath}|${this.inputs.IdempotencyKey}`;
        const row = stateStore.idempotencyRows.get(key);
        if (row && row.OwnerToken === this.inputs.OwnerToken && row.ActorScope === this.inputs.ActorScope && row.State === "IN_PROGRESS") {
          row.State = this.inputs.State;
          return { recordset: [], rowsAffected: [1] };
        }
        return { recordset: [], rowsAffected: [0] };
      }
      // DomainOutbox INSERT
      if (q.includes("INSERT INTO [dbo].[DomainOutbox]")) {
        const exists = stateStore.outboxRows.some(
          (r) =>
            r.TenantDb === this.inputs.TenantDb &&
            r.EventType === this.inputs.EventType &&
            r.DeduplicationKey === this.inputs.DeduplicationKey
        );
        if (!exists) {
          stateStore.outboxRows.push({
            TenantDb: this.inputs.TenantDb,
            EventType: this.inputs.EventType,
            AggregateId: this.inputs.AggregateId,
            DeduplicationKey: this.inputs.DeduplicationKey,
            PayloadJson: this.inputs.PayloadJson,
          });
        }
        return { recordset: [], rowsAffected: [exists ? 0 : 1] };
      }

      // Orders / Settlement mocks for /complete-online-payment tests
      if (q.includes("FROM SettlementHeader")) {
        return { recordset: stateStore.existingSettlement ? [stateStore.existingSettlement] : [], rowsAffected: [0] };
      }
      if (q.includes("FROM RestaurantOrderCur")) {
        return {
          recordset: [
            {
              OrderId: "11111111-1111-1111-1111-111111111111",
              OrderNumber: this.inputs.orderNo || "20261203-0001",
              Tableno: "T1",
              TotalAmount: 25.0,
              TaxAmount: 2.0,
              SubTotal: 23.0,
              DiscountAmount: 0,
              ServiceChargeAmount: 0,
              Pax: 2,
              start_date: "2026-12-03",
            },
          ],
          rowsAffected: [1],
        };
      }
      if (q.includes("FROM RestaurantOrderDetailCur")) {
        return { recordset: [], rowsAffected: [0] };
      }
      if (q.includes("FROM [dbo].[Paymode]")) {
        const tenantRows = stateStore.tenantPaymodes?.[stateStore.currentTenantDb];
        if (tenantRows) {
          stateStore.paymodeQueryCount = (stateStore.paymodeQueryCount || 0) + 1;
          return { recordset: tenantRows.filter((r) => !q.includes("Active = 1") || r.Active), rowsAffected: [tenantRows.length] };
        }
        return { recordset: [{ Position: 1, PayMode: "Yeahpay Paynow", Description: "PayNow", Active: true }], rowsAffected: [1] };
      }
      if (q.includes("FROM Paymode")) {
        return { recordset: [{ Position: 1, PayMode: "Yeahpay Paynow", Description: "PayNow" }], rowsAffected: [1] };
      }
      if (q.includes("FROM AppSettings")) {
        const appRow = stateStore.tenantAppSettings?.[stateStore.currentTenantDb];
        stateStore.appSettingsQueryCount = (stateStore.appSettingsQueryCount || 0) + 1;
        return { recordset: appRow ? [{ ...appRow }] : [], rowsAffected: [appRow ? 1 : 0] };
      }
      if (q.includes("FROM CompanySettings")) {
        const csRow = stateStore.tenantCompanySettings?.[stateStore.currentTenantDb];
        return { recordset: csRow ? [{ ...csRow }] : [], rowsAffected: [csRow ? 1 : 0] };
      }
      if (q.includes("FROM PrintMaster")) {
        const pmRows = stateStore.tenantPrintMaster?.[stateStore.currentTenantDb] || [];
        return { recordset: pmRows.map((r) => ({ ...r })), rowsAffected: [pmRows.length] };
      }
      if (q.includes("FROM DishMaster d WITH (NOLOCK)")) {
        const comboRows = stateStore.tenantCombos?.[stateStore.currentTenantDb] || [];
        return { recordset: comboRows.map((r) => ({ ...r })), rowsAffected: [comboRows.length] };
      }
      if (q.includes("FROM ImageList")) {
        const imgBuf = stateStore.tenantImages?.[stateStore.currentTenantDb]?.[this.inputs.Imageid];
        return { recordset: imgBuf ? [{ ImageData: imgBuf }] : [], rowsAffected: [imgBuf ? 1 : 0] };
      }
      if (q.includes("WITH DishModifiersCTE AS")) {
        const mods = stateStore.tenantModifiers?.[stateStore.currentTenantDb] || [];
        return { recordset: mods.map((r) => ({ ...r })), rowsAffected: [mods.length] };
      }
      if (q.includes("FROM TableMaster")) {
        return {
          recordset: [{ TableId: "22222222-2222-2222-2222-222222222222", TableNumber: "T1", DiningSection: "4" }],
          rowsAffected: [1],
        };
      }
      if (q.includes("NEWID()")) {
        return { recordset: [{ id: "33333333-3333-3333-3333-333333333333" }], rowsAffected: [1] };
      }
      if (q.includes("StartDate FROM DateEntry")) {
        return { recordset: [{ StartDate: new Date("2026-12-03T00:00:00Z") }], rowsAffected: [1] };
      }
      if (q.includes("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS")) {
        return { recordset: [], rowsAffected: [0] };
      }
      return { recordset: [], rowsAffected: [1] };
    }
  }

  class MockTransaction {
    constructor(pool) {
      this.pool = pool;
      this.begun = false;
      this.committed = false;
      this.rolledBack = false;
    }
    async begin() {
      this.begun = true;
      stateStore.txEvents.push("begin");
    }
    request() {
      return new MockRequest(this);
    }
    async commit() {
      stateStore.txEvents.push("commit_attempt");
      if (stateStore.failOnCommit && stateStore.failOnCommit()) {
        throw new Error("Simulated commit transport failure");
      }
      this.committed = true;
      stateStore.txEvents.push("commit");
    }
    async rollback() {
      this.rolledBack = true;
      stateStore.txEvents.push("rollback");
    }
  }

  class MockPool {
    request() {
      return new MockRequest(null);
    }
  }

  return {
    NVarChar: () => "NVarChar",
    VarChar: () => "VarChar",
    Char: () => "Char",
    MAX: "MAX",
    UniqueIdentifier: "UniqueIdentifier",
    Int: "Int",
    Bit: "Bit",
    Decimal: () => "Decimal",
    Date: "Date",
    Request: MockRequest,
    Transaction: MockTransaction,
    ConnectionPool: MockPool,
    __mockPool: new MockPool(),
  };
}

function createMockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.body = undefined;
  res.headersSent = false;
  res.status = function (code) {
    this.statusCode = code;
    return this;
  };
  res.setHeader = function (k, v) {
    this.headers[String(k).toLowerCase()] = v;
  };
  res.getHeaders = function () {
    return { ...this.headers };
  };
  res.json = function (payload) {
    this.headers["content-type"] = "application/json";
    return this.send(JSON.stringify(payload));
  };
  res.send = function (body) {
    this.body = body;
    this.headersSent = true;
    this.emit("finish");
    return this;
  };
  res.end = function () {
    this.headersSent = true;
    this.emit("finish");
    return this;
  };
  return res;
}

function createMockExpress() {
  function Router() {
    const stack = [];
    const register = (method, pathArg, ...handlers) => {
      stack.push({ method, path: pathArg, handlers });
    };
    const r = function (req, res, next) {
      return next();
    };
    r.stack = stack;
    r.use = (...args) => {
      if (typeof args[0] === "string") {
        register("USE", args[0], ...args.slice(1));
      } else {
        register("USE", "*", ...args);
      }
    };
    ["get", "post", "put", "patch", "delete"].forEach((m) => {
      r[m] = (p, ...h) => register(m.toUpperCase(), p, ...h);
    });
    return r;
  }
  const express = () => ({});
  express.Router = Router;
  return express;
}

async function runTests() {
  process.env.APP_ENV = "staging";
  process.env.DB_SERVER = "staging-sql.local";
  process.env.DB_NAME = "UCSPONDY";
  process.env.DB_USER = "staging_user";
  process.env.DB_PASSWORD = "test-password";
  process.env.DB_PORT = "1433";
  process.env.STAGING_ALLOWED_DB_SERVERS = "staging-sql.local";
  process.env.STAGING_ALLOWED_DB_NAMES = "UCSPONDY";
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
  const stateStore = {
    idempotencyRows: new Map(),
    outboxRows: [],
    queries: [],
    txEvents: [],
    failOnQuery: null,
    failOnCommit: null,
    failErrorMessage: null,
    existingSettlement: null,
    currentTenantDb: "UCSPONDY",
    tenantPaymodes: {},
    tenantAppSettings: {},
    tenantCompanySettings: {},
    paymodeQueryCount: 0,
    appSettingsQueryCount: 0,
  };

  const mockSql = createMockSqlModule(stateStore);
  const mockExpress = createMockExpress();
  const emittedEvents = [];
  let printQueueCalls = 0;

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "mssql") return mockSql;
    if (request === "express") return mockExpress;
    if (request === "dotenv") return { config: () => ({}) };
    if (request === "sharp") {
      return () => ({ resize: () => ({ jpeg: () => ({ toBuffer: async () => Buffer.from("compressed") }) }) });
    }
    if (request === "multer") return () => ({ single: () => (req, res, next) => next(), any: () => (req, res, next) => next() });
    if (request === "jsonwebtoken") {
      return {
        verify: (token, secret, cb) => cb(null, { userId: "user-1", role: "CASHIER", databaseName: "UCSPONDY" }),
      };
    }
    if (request.endsWith("/config/db") || request.endsWith("\\config\\db")) {
      return {
        poolPromise: Promise.resolve(mockSql.__mockPool),
        sql: mockSql,
        getPool: () => mockSql.__mockPool,
        getTenantPool: async () => mockSql.__mockPool,
        tenancyContext: {
          getStore: () => ({ databaseName: stateStore.currentTenantDb }),
        },
      };
    }
    if (request.endsWith("/utils/organizationHelper") || request.endsWith("\\utils\\organizationHelper")) {
      return { getActiveOrganization: async () => ({ OrganizationId: "org-1", BusinessUnitId: "bu-1" }) };
    }
    if (request.endsWith("/utils/printHelper") || request.endsWith("\\utils\\printHelper")) {
      return {
        queueQRPrintJobs: async () => {
          printQueueCalls++;
        },
      };
    }
    if (request.endsWith("/services/payment.service") || request.endsWith("\\services\\payment.service")) {
      return { processSplitPayments: async () => {} };
    }
    if (request.endsWith("/utils/timezoneHelper") || request.endsWith("\\utils\\timezoneHelper")) {
      return { getBusinessDaySqlBounds: () => ({}) };
    }
    if (request.endsWith("/utils/environment") || request.endsWith("\\utils\\environment")) {
      return {
        isRuntimeDdlAllowed: () => false,
        getJwtSecret: () => "test-secret",
      };
    }
    return originalLoad.apply(this, arguments);
  };

  try {
    const durable = require(path.resolve(__dirname, "../utils/durableIdempotency"));
    const idempotencyMiddleware = require(path.resolve(__dirname, "../middleware/idempotency"));

    let passed = 0;
    const test = async (name, fn) => {
      await fn();
      passed++;
      console.log(`PASS: ${name}`);
    };

    // 1. Durable SQL state machine: acquire -> commit -> post-commit error -> retry replays 200
    await test("1. Durable SQL commit survives post-commit error and replays 200", async () => {
      const pool = mockSql.__mockPool;
      const hash = durable.hashPayload({ amount: 10 });
      const acq = await durable.acquireOperation({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-1",
        actorScope: "USER:u1",
        payloadHash: hash,
      });
      assert.strictEqual(acq.action, "ACQUIRED");
      assert.ok(acq.ownerToken);

      const tx = new mockSql.Transaction(pool);
      await tx.begin();
      await durable.commitOperationInTx({
        transaction: tx,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-1",
        actorScope: "USER:u1",
        ownerToken: acq.ownerToken,
        statusCode: 200,
        responseBody: { success: true, billNo: "B-1" },
        outboxEvents: [{ aggregateType: "SALE", aggregateId: "B-1", eventType: "COMMITTED", payload: { ok: true } }],
      });
      await tx.commit();

      // Retry with same key & payload replays 200
      const retry = await durable.acquireOperation({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-1",
        actorScope: "USER:u1",
        payloadHash: hash,
      });
      assert.strictEqual(retry.action, "REPLAY");
      assert.strictEqual(retry.statusCode, 200);
      assert.deepStrictEqual(retry.responseBody, { success: true, billNo: "B-1" });
      assert.strictEqual(stateStore.outboxRows.length, 1);
      assert.notStrictEqual(stateStore.outboxRows[0].DeduplicationKey, "undefined");
      assert.ok(stateStore.queries.some((q) => q.sql.includes("[Status]") && q.sql.includes("DomainOutbox")));
    });

    // 2. Payload mismatch -> 422
    await test("2. Durable SQL rejects same key with different payload (PAYLOAD_MISMATCH)", async () => {
      const res = await durable.acquireOperation({
        pool: mockSql.__mockPool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-1",
        actorScope: "USER:u1",
        payloadHash: durable.hashPayload({ amount: 999 }),
      });
      assert.strictEqual(res.action, "PAYLOAD_MISMATCH");
    });

    // 3. Cross-user actorScope mismatch -> 403
    await test("3. Durable SQL rejects cross-actor key reuse (FORBIDDEN_ACTOR)", async () => {
      const res = await durable.acquireOperation({
        pool: mockSql.__mockPool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-1",
        actorScope: "USER:u2",
        payloadHash: durable.hashPayload({ amount: 10 }),
      });
      assert.strictEqual(res.action, "FORBIDDEN_ACTOR");
    });

    // 4. Stale ownerToken rejected; UNKNOWN blocks retry; ROLLED_BACK allows retry
    await test("4. Stale ownerToken rejected, UNKNOWN blocks retry, ROLLED_BACK allows retry", async () => {
      const pool = mockSql.__mockPool;
      const hash = durable.hashPayload({ x: 1 });
      const acq = await durable.acquireOperation({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        payloadHash: hash,
      });
      assert.strictEqual(acq.action, "ACQUIRED");

      // Concurrent request sees IN_PROGRESS
      const conc = await durable.acquireOperation({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        payloadHash: hash,
      });
      assert.strictEqual(conc.action, "IN_PROGRESS");

      // Stale ownerToken cannot mutate
      const staleOk = await durable.markOperationOutcome({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        ownerToken: "wrong-token",
        state: "ROLLED_BACK",
      });
      assert.strictEqual(staleOk, false);

      // Valid ownerToken marks ROLLED_BACK -> retry allowed
      const rbOk = await durable.markOperationOutcome({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        ownerToken: acq.ownerToken,
        state: "ROLLED_BACK",
      });
      assert.strictEqual(rbOk, true);

      const acq2 = await durable.acquireOperation({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        payloadHash: hash,
      });
      assert.strictEqual(acq2.action, "ACQUIRED");
      assert.notStrictEqual(acq2.ownerToken, acq.ownerToken);

      // Mark UNKNOWN -> blocks retry
      await durable.markOperationOutcome({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        ownerToken: acq2.ownerToken,
        state: "UNKNOWN",
      });
      const afterUnk = await durable.acquireOperation({
        pool,
        tenantDb: "UCSPONDY",
        method: "POST",
        routePath: "/api/sales/save",
        idempotencyKey: "k-2",
        actorScope: "USER:u1",
        payloadHash: hash,
      });
      assert.strictEqual(afterUnk.action, "UNKNOWN");
    });

    // 5. Middleware: 5xx -> UNKNOWN (never deleted); finish-without-send -> UNKNOWN; legacy no-key passes
    await test("5. Middleware 5xx & finish-without-send transition to UNKNOWN; no-key passes through", async () => {
      // Legacy no-key
      let passedNext = false;
      idempotencyMiddleware(
        { method: "POST", headers: {}, body: {}, baseUrl: "/api", path: "/x", databaseName: "UCSPONDY" },
        createMockRes(),
        () => {
          passedNext = true;
        }
      );
      assert.strictEqual(passedNext, true);

      // 5xx -> UNKNOWN
      const req500 = {
        method: "POST",
        headers: { "x-request-id": "mw-500" },
        body: { a: 1 },
        baseUrl: "/api/orders",
        path: "/send",
        databaseName: "UCSPONDY",
        user: { userId: "u1" },
      };
      const res500 = createMockRes();
      idempotencyMiddleware(req500, res500, () => {
        res500.status(500).json({ error: "boom" });
      });

      const retryRes = createMockRes();
      let retryExecuted = false;
      const req500Retry = {
        method: "POST",
        headers: { "x-request-id": "mw-500" },
        body: { a: 1 },
        baseUrl: "/api/orders",
        path: "/send",
        databaseName: "UCSPONDY",
        user: { userId: "u1" },
      };
      idempotencyMiddleware(req500Retry, retryRes, () => {
        retryExecuted = true;
      });
      assert.strictEqual(retryExecuted, false);
      assert.strictEqual(retryRes.statusCode, 409);
      assert.strictEqual(JSON.parse(retryRes.body).code, "IDEMPOTENCY_OUTCOME_UNKNOWN");

      // finish-without-send -> UNKNOWN
      const reqAbort = {
        method: "POST",
        headers: { "x-request-id": "mw-abort" },
        body: { a: 2 },
        baseUrl: "/api/orders",
        path: "/send",
        databaseName: "UCSPONDY",
        user: { userId: "u1" },
      };
      const resAbort = createMockRes();
      idempotencyMiddleware(reqAbort, resAbort, () => {
        resAbort.end();
      });

      const retryAbort = createMockRes();
      const reqAbortRetry = {
        method: "POST",
        headers: { "x-request-id": "mw-abort" },
        body: { a: 2 },
        baseUrl: "/api/orders",
        path: "/send",
        databaseName: "UCSPONDY",
        user: { userId: "u1" },
      };
      idempotencyMiddleware(reqAbortRetry, retryAbort, () => {});
      assert.strictEqual(retryAbort.statusCode, 409);
      assert.strictEqual(JSON.parse(retryAbort.body).code, "IDEMPOTENCY_OUTCOME_UNKNOWN");
    });

    // 6. sales.js middleware ordering: authenticateToken runs BEFORE idempotencyMiddleware
    await test("6. sales.js runs authenticateToken before idempotencyMiddleware", async () => {
      const salesRouter = require(path.resolve(__dirname, "../routes/sales"));
      const { authenticateToken } = require(path.resolve(__dirname, "../middleware/auth"));
      const useLayers = salesRouter.stack.filter((s) => s.method === "USE");
      const authIdx = useLayers.findIndex((s) => s.handlers.includes(authenticateToken));
      const idemIdx = useLayers.findIndex((s) => s.handlers.includes(idempotencyMiddleware));
      assert.ok(authIdx >= 0, "authenticateToken must be mounted on sales router");
      assert.ok(idemIdx > authIdx, "idempotencyMiddleware must be mounted AFTER authenticateToken on sales router");
    });

    // 7. orders.js /complete-online-payment: atomic rollback on mid-tx error & zero side effects
    await test("7. /complete-online-payment rolls back entire transaction and emits zero side effects on mid-tx error", async () => {
      process.env.USE_DURABLE_IDEMPOTENCY = "true";
      const ordersRouter = require(path.resolve(__dirname, "../routes/orders"));
      const layer = ordersRouter.stack.find((s) => s.method === "POST" && s.path === "/complete-online-payment");
      assert.ok(layer, "/complete-online-payment route must exist");
      const handler = layer.handlers[layer.handlers.length - 1];

      stateStore.txEvents = [];
      emittedEvents.length = 0;
      printQueueCalls = 0;
      stateStore.failOnQuery = (q) => q.includes("UPDATE RestaurantOrderCur") && q.includes("isOrderClosed = 1");

      const req = {
        method: "POST",
        headers: { "x-request-id": "qr-fail-1" },
        body: { orderId: "20261203-0001", tableNo: "TW1", tableId: "TW1", paymentMethod: "Yeahpay Paynow", totalAmount: 25 },
        databaseName: "UCSPONDY",
        app: {
          get: (k) => (k === "io" ? { emit: (ev, data) => emittedEvents.push({ ev, data }) } : null),
        },
      };
      const res = createMockRes();
      await handler(req, res);

      assert.strictEqual(res.statusCode, 500);
      assert.deepStrictEqual(
        stateStore.txEvents,
        ["begin", "commit_attempt", "commit", "begin", "rollback"],
        "Lock acquisition commits, then domain atomicTx must roll back without committing on mid-tx error"
      );
      assert.strictEqual(emittedEvents.length, 0, "Zero Socket.IO events on rollback");
      assert.strictEqual(printQueueCalls, 0, "Zero print jobs on rollback");

      const key = "UCSPONDY|POST|/api/orders/complete-online-payment|qr-fail-1";
      assert.strictEqual(stateStore.idempotencyRows.get(key).State, "ROLLED_BACK");

      // Now clear injected error and retry with the same X-Request-ID -> succeeds & commits atomically
      stateStore.failOnQuery = null;
      stateStore.txEvents = [];
      const resOk = createMockRes();
      await handler({ ...req }, resOk);
      assert.strictEqual(resOk.statusCode, 200);
      assert.strictEqual(JSON.parse(resOk.body).success, true);
      assert.ok(stateStore.txEvents.includes("commit"));
      assert.strictEqual(stateStore.idempotencyRows.get(key).State, "COMMITTED");
      assert.ok(emittedEvents.length > 0, "Socket.IO events emitted post-commit");
      assert.strictEqual(printQueueCalls, 1, "Print jobs queued post-commit");

      // Replay with same key returns 200 without opening domain atomicTx or re-running print/socket side effects
      stateStore.txEvents = [];
      const resReplay = createMockRes();
      await handler({ ...req }, resReplay);
      assert.strictEqual(resReplay.statusCode, 200);
      assert.deepStrictEqual(
        stateStore.txEvents,
        ["begin", "commit_attempt", "commit"],
        "Replay only checks ApiIdempotencyKeys without opening domain atomicTx"
      );
      assert.strictEqual(printQueueCalls, 1, "Replay must not re-queue print jobs");
    });

    // 8. Ambiguous commit() failure marks UNKNOWN (NEVER ROLLED_BACK) in orders.js & transactionHelper.js
    await test("8. Ambiguous commit() failure marks UNKNOWN (never ROLLED_BACK) and blocks retry", async () => {
      process.env.USE_DURABLE_IDEMPOTENCY = "true";
      const ordersRouter = require(path.resolve(__dirname, "../routes/orders"));
      const { runInTransaction } = require(path.resolve(__dirname, "../utils/transactionHelper"));
      const layer = ordersRouter.stack.find((s) => s.method === "POST" && s.path === "/complete-online-payment");
      const handler = layer.handlers[layer.handlers.length - 1];

      // 8a. runInTransaction flags commitAmbiguous without calling rollback()
      let commitCall = 0;
      stateStore.txEvents = [];
      stateStore.failOnCommit = () => true;
      let txErrCaught = null;
      try {
        await runInTransaction(async () => "ok", { name: "TestAmbiguousCommit" });
      } catch (e) {
        txErrCaught = e;
      }
      assert.ok(txErrCaught && txErrCaught.commitAmbiguous === true, "runInTransaction must flag commitAmbiguous=true");
      assert.ok(!stateStore.txEvents.includes("rollback"), "Must NOT call rollback() when commit() itself throws");

      // 8b. /complete-online-payment marks UNKNOWN when domain atomicTx.commit() throws (acquireOperation commits first)
      commitCall = 0;
      stateStore.txEvents = [];
      stateStore.failOnCommit = () => {
        commitCall++;
        return commitCall === 2; // 1st commit is acquireOperation, 2nd is domain atomicTx.commit()
      };
      const reqAmbig = {
        method: "POST",
        headers: { "x-request-id": "qr-commit-ambig-1" },
        body: { orderId: "20261203-0002", tableNo: "TW1", tableId: "TW1", paymentMethod: "Yeahpay Paynow", totalAmount: 25 },
        databaseName: "UCSPONDY",
        app: { get: () => null },
      };
      const resAmbig = createMockRes();
      await handler(reqAmbig, resAmbig);
      stateStore.failOnCommit = null;

      assert.strictEqual(resAmbig.statusCode, 500);
      assert.ok(!stateStore.txEvents.includes("rollback"), "Must NOT call rollback() after commitAttempted=true");
      const key = "UCSPONDY|POST|/api/orders/complete-online-payment|qr-commit-ambig-1";
      assert.notStrictEqual(stateStore.idempotencyRows.get(key).State, "ROLLED_BACK", "Must NEVER mark ROLLED_BACK on commit() failure");
      assert.ok(
        stateStore.queries.some((q) => q.inputs.IdempotencyKey === "qr-commit-ambig-1" && q.inputs.State === "UNKNOWN"),
        "Handler must issue markOperationOutcome with State='UNKNOWN' on commit() failure"
      );

      // Simulate server-side uncommitted state (IN_PROGRESS -> UNKNOWN) and verify retry is blocked with 409
      stateStore.idempotencyRows.get(key).State = "UNKNOWN";
      const resRetry = createMockRes();
      await handler({ ...reqAmbig }, resRetry);
      assert.strictEqual(resRetry.statusCode, 409);
      assert.strictEqual(JSON.parse(resRetry.body).code, "IDEMPOTENCY_OUTCOME_UNKNOWN");
    });

    // 9. Tenant-scoped Paymode & settings caching + external-writer freshness & authoritative checkout validation
    await test("9. Tenant-scoped Paymode/settings cache isolates tenants and handles external-writer freshness", async () => {
      const settingsCache = require(path.resolve(__dirname, "../utils/settingsCache"));
      settingsCache.invalidateCache();
      process.env.SETTINGS_CACHE_TTL_MS = "50";

      stateStore.tenantPaymodes = {
        UCSPONDY: [{ Position: 1, PayMode: "CAS", Description: "Cash A", Active: true }],
        TENANT_B: [{ Position: 1, PayMode: "CARD", Description: "Card B", Active: true }],
      };
      stateStore.tenantAppSettings = {
        UCSPONDY: { ShopName: "Shop A" },
        TENANT_B: { ShopName: "Shop B" },
      };
      stateStore.paymodeQueryCount = 0;
      stateStore.appSettingsQueryCount = 0;

      // Read Tenant A & Tenant B -> separate cache keys, cache HIT on second read
      stateStore.currentTenantDb = "UCSPONDY";
      const pmA1 = await settingsCache.getActivePaymodes("UCSPONDY");
      stateStore.currentTenantDb = "TENANT_B";
      const pmB1 = await settingsCache.getActivePaymodes("TENANT_B");
      stateStore.currentTenantDb = "UCSPONDY";
      const pmA2 = await settingsCache.getActivePaymodes("UCSPONDY");
      assert.strictEqual(pmA1[0].PayMode, "CAS");
      assert.strictEqual(pmB1[0].PayMode, "CARD");
      assert.strictEqual(pmA2[0].PayMode, "CAS");
      assert.strictEqual(stateStore.paymodeQueryCount, 2, "Second read for UCSPONDY must hit tenant-scoped cache");

      stateStore.currentTenantDb = "UCSPONDY";
      const appA1 = await settingsCache.getAppSettings("UCSPONDY");
      stateStore.currentTenantDb = "TENANT_B";
      const appB1 = await settingsCache.getAppSettings("TENANT_B");
      assert.strictEqual(appA1.ShopName, "Shop A");
      assert.strictEqual(appB1.ShopName, "Shop B");

      // External writer mutates UCSPONDY Paymode & AppSettings directly in SQL without calling invalidateCache
      stateStore.currentTenantDb = "UCSPONDY";
      stateStore.tenantPaymodes.UCSPONDY = [{ Position: 1, PayMode: "PAYNOW", Description: "PayNow A", Active: true }];
      stateStore.tenantAppSettings.UCSPONDY = { ShopName: "Shop A External" };

      // Authoritative checkout validation (with transaction or bypassCache) MUST immediately see external writer update
      const checkoutTx = new mockSql.Transaction(mockSql.__mockPool);
      const authPm = await settingsCache.getActivePaymodes("UCSPONDY", { transaction: checkoutTx });
      assert.strictEqual(authPm[0].PayMode, "PAYNOW", "Authoritative checkout query must bypass cache");

      // Tenant B remains isolated even when UCSPONDY cache is invalidated
      settingsCache.invalidateCache("UCSPONDY");
      const pmBStillCached = await settingsCache.getActivePaymodes("TENANT_B");
      assert.strictEqual(pmBStillCached[0].PayMode, "CARD");

      // Wait for short TTL (50ms) -> cached reads auto-refresh external-writer changes without manual invalidation
      await new Promise((r) => setTimeout(r, 70));
      const appARefreshed = await settingsCache.getAppSettings("UCSPONDY");
      assert.strictEqual(appARefreshed.ShopName, "Shop A External");
      delete process.env.SETTINGS_CACHE_TTL_MS;
    });

    // 10. PrintMaster tenant-scoped cache + external-writer freshness
    await test("10. PrintMaster cache isolates tenants and respects bypassCache & TTL freshness", async () => {
      const settingsCache = require(path.resolve(__dirname, "../utils/settingsCache"));
      settingsCache.invalidateCache();
      process.env.SETTINGS_CACHE_TTL_MS = "50";

      stateStore.tenantPrintMaster = {
        UCSPONDY: [{ PrinterId: 1, PrinterName: "Kitchen-A" }],
        TENANT_B: [{ PrinterId: 1, PrinterName: "Kitchen-B" }],
      };

      stateStore.currentTenantDb = "UCSPONDY";
      const prA = await settingsCache.getPrintMasterConfig("UCSPONDY");
      stateStore.currentTenantDb = "TENANT_B";
      const prB = await settingsCache.getPrintMasterConfig("TENANT_B");
      assert.strictEqual(prA[0].PrinterName, "Kitchen-A");
      assert.strictEqual(prB[0].PrinterName, "Kitchen-B");

      // External writer updates UCSPONDY PrintMaster
      stateStore.currentTenantDb = "UCSPONDY";
      stateStore.tenantPrintMaster.UCSPONDY = [{ PrinterId: 1, PrinterName: "Kitchen-A-External" }];

      // bypassCache sees external update immediately
      const freshA = await settingsCache.getPrintMasterConfig("UCSPONDY", { bypassCache: true });
      assert.strictEqual(freshA[0].PrinterName, "Kitchen-A-External");

      // Invalidate UCSPONDY only -> TENANT_B stays cached
      settingsCache.invalidateCache("UCSPONDY");
      const prBStill = await settingsCache.getPrintMasterConfig("TENANT_B");
      assert.strictEqual(prBStill[0].PrinterName, "Kitchen-B");
      delete process.env.SETTINGS_CACHE_TTL_MS;
    });

    // 11. combo.js & menu.js tenant-scoped cache isolation (no cross-tenant leaks)
    await test("11. combo.js & menu.js caches isolate tenants (list, modifiers, imageCache)", async () => {
      const comboRouter = require(path.resolve(__dirname, "../routes/combo"));
      const menuRouter = require(path.resolve(__dirname, "../routes/menu"));

      stateStore.tenantCombos = {
        UCSPONDY: [{ DishId: "c1", Name: "Combo Tenant A" }],
        TENANT_B: [{ DishId: "c2", Name: "Combo Tenant B" }],
      };
      stateStore.tenantImages = {
        UCSPONDY: { "img-1": Buffer.from("TENANT_A_IMG") },
        TENANT_B: { "img-1": Buffer.from("TENANT_B_IMG") },
      };
      stateStore.tenantModifiers = {
        UCSPONDY: [{ ModifierID: "m1", ModifierName: "Mod A" }],
        TENANT_B: [{ ModifierID: "m2", ModifierName: "Mod B" }],
      };

      const comboListLayer = comboRouter.stack.find((s) => s.method === "GET" && s.path === "/list");
      const comboListHandler = comboListLayer.handlers[comboListLayer.handlers.length - 1];

      stateStore.currentTenantDb = "UCSPONDY";
      const resComboA = createMockRes();
      await comboListHandler({ databaseName: "UCSPONDY", query: {} }, resComboA);
      assert.strictEqual(JSON.parse(resComboA.body).data[0].Name, "Combo Tenant A");

      stateStore.currentTenantDb = "TENANT_B";
      const resComboB = createMockRes();
      await comboListHandler({ databaseName: "TENANT_B", query: {} }, resComboB);
      assert.strictEqual(JSON.parse(resComboB.body).data[0].Name, "Combo Tenant B");

      // menu.js imageCache isolation for identical imageId across tenants
      const imgLayer = menuRouter.stack.find((s) => s.method === "GET" && s.path === "/image/:imageId");
      const imgHandler = imgLayer.handlers[imgLayer.handlers.length - 1];

      const makeImgRes = () => {
        const r = createMockRes();
        r.set = () => r;
        r.type = () => r;
        return r;
      };

      stateStore.currentTenantDb = "UCSPONDY";
      const resImgA = makeImgRes();
      await imgHandler({ databaseName: "UCSPONDY", params: { imageId: "img-1" } }, resImgA);
      assert.strictEqual(resImgA.body.toString(), "TENANT_A_IMG");

      stateStore.currentTenantDb = "TENANT_B";
      const resImgB = makeImgRes();
      await imgHandler({ databaseName: "TENANT_B", params: { imageId: "img-1" } }, resImgB);
      assert.strictEqual(resImgB.body.toString(), "TENANT_B_IMG");

      // menu.js modifiers/:dishId isolation
      const modLayer = menuRouter.stack.find((s) => s.method === "GET" && s.path === "/modifiers/:dishId");
      const modHandler = modLayer.handlers[modLayer.handlers.length - 1];

      stateStore.currentTenantDb = "UCSPONDY";
      const resModA = createMockRes();
      await modHandler({ databaseName: "UCSPONDY", params: { dishId: "d1" } }, resModA);
      assert.strictEqual(JSON.parse(resModA.body)[0].ModifierName, "Mod A");

      stateStore.currentTenantDb = "TENANT_B";
      const resModB = createMockRes();
      await modHandler({ databaseName: "TENANT_B", params: { dishId: "d1" } }, resModB);
      assert.strictEqual(JSON.parse(resModB.body)[0].ModifierName, "Mod B");
    });

    console.log(`\nALL DURABLE IDEMPOTENCY TESTS PASSED (${passed}/${passed})`);
    process.exit(0);
  } finally {
    Module._load = originalLoad;
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
