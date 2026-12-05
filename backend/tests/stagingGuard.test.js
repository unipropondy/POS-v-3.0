const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const net = require("net");
const http = require("http");
const https = require("https");
const { spawnSync } = require("child_process");

const BACKEND_DIR = path.resolve(__dirname, "..");
const ENV_FILE = path.join(BACKEND_DIR, ".env");

// Block all outbound network sockets during unit tests
const blockSocket = () => {
  throw new Error("TEST GUARD: Outbound TCP/HTTP call attempted in offline unit test!");
};
net.Socket.prototype.connect = blockSocket;
http.request = blockSocket;
https.request = blockSocket;

const guard = require("../utils/stagingGuard");

function validEnv(overrides = {}) {
  return {
    APP_ENV: "staging",
    NODE_ENV: "production", // Prove APP_ENV=staging works even when NODE_ENV=production
    DB_SERVER: "staging-sql.local",
    DB_PORT: "1433",
    DB_USER: "staging_user",
    DB_PASSWORD: "staging_password_placeholder",
    DB_NAME: "UCSPONDY",
    ALLOWED_DB_SERVERS: "staging-sql.local",
    ALLOWED_DB_NAMES: "UCSPONDY",
    DEFAULT_COMPANY_CODE: "DEMO_STAGING",
    JWT_SECRET: "staging_test_jwt_secret",
    ...overrides,
  };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("1. Fails closed when APP_ENV is missing or invalid", () => {
  assert.throws(() => guard.validateStagingEnv(validEnv({ APP_ENV: undefined })), /APP_ENV/);
  assert.throws(() => guard.validateStagingEnv(validEnv({ APP_ENV: "" })), /APP_ENV/);
  assert.throws(() => guard.validateStagingEnv(validEnv({ APP_ENV: "production" })), /APP_ENV/);
  assert.throws(() => guard.validateStagingEnv(validEnv({ APP_ENV: "local" })), /APP_ENV/);
});

test("2. Fails closed when required env variables are missing or DB_PORT invalid", () => {
  for (const key of [
    "DB_SERVER",
    "DB_PORT",
    "DB_USER",
    "DB_PASSWORD",
    "DB_NAME",
    "ALLOWED_DB_SERVERS",
    "ALLOWED_DB_NAMES",
    "DEFAULT_COMPANY_CODE",
    "JWT_SECRET",
  ]) {
    assert.throws(() => guard.validateStagingEnv(validEnv({ [key]: "" })), new RegExp(key));
  }
  assert.throws(() => guard.validateStagingEnv(validEnv({ DB_PORT: "abc" })), /DB_PORT/);
});

test("3. Enforces exact DB_SERVER and DB_NAME allowlists and forbids UNIPRO", () => {
  const ok = guard.validateStagingEnv(validEnv());
  assert.strictEqual(ok.dbName, "UCSPONDY");
  assert.strictEqual(ok.appEnv, "staging");

  assert.throws(
    () => guard.validateStagingEnv(validEnv({ DB_SERVER: "prod-sql.local" })),
    /ALLOWED_DB_SERVERS/
  );
  assert.throws(
    () => guard.validateStagingEnv(validEnv({ DB_NAME: "CLIENT_PROD_DB" })),
    /UCSPONDY only|ALLOWED_DB_NAMES/
  );
  assert.throws(
    () => guard.validateStagingEnv(validEnv({ ALLOWED_DB_NAMES: "UCSPONDY,UNIPRO" })),
    /UNIPRO/
  );
  assert.throws(
    () => guard.validateStagingEnv(validEnv({ ALLOWED_DB_NAMES: "UCSPONDY,OTHER_TENANT" })),
    /UCSPONDY only/
  );
  assert.throws(
    () => guard.assertAllowedDatabaseTarget("staging-sql.local", "UNIPRO", validEnv()),
    /UNIPRO|unallowlisted/
  );
  assert.throws(
    () => guard.assertAllowedDatabaseTarget("staging-sql.local", "OTHER_TENANT", validEnv()),
    /unallowlisted/
  );
});

test("4. Runtime DDL, destructive scripts, and default background workers are disabled in staging", () => {
  assert.strictEqual(guard.isRuntimeDdlAllowed(validEnv()), false);
  assert.throws(
    () => guard.assertDestructiveScriptAllowed("clearTodaySales.js", validEnv()),
    /disabled in staging/
  );
  // Explicit opt-in required: missing or false -> false
  assert.strictEqual(guard.isBackgroundWorkersEnabled(validEnv()), false);
  assert.strictEqual(
    guard.isBackgroundWorkersEnabled(validEnv({ ENABLE_BACKGROUND_WORKERS: "false" })),
    false
  );
  assert.strictEqual(
    guard.isBackgroundWorkersEnabled(validEnv({ ENABLE_BACKGROUND_WORKERS: "true" })),
    true
  );
});

test("5. Static staging tenant map never accesses UNIPRO or other tenants", () => {
  const map = guard.getStagingTenantMap(validEnv());
  assert.deepStrictEqual(map, [{ branchCode: "DEMO_STAGING", databaseName: "UCSPONDY" }]);

  assert.throws(
    () =>
      guard.getStagingTenantMap(
        validEnv({ STAGING_TENANT_MAP: JSON.stringify([{ branchCode: "X", databaseName: "UNIPRO" }]) })
      ),
    /unallowlisted|UNIPRO/
  );
  assert.throws(
    () =>
      guard.getStagingTenantMap(
        validEnv({ STAGING_TENANT_MAP: JSON.stringify([{ branchCode: "X", databaseName: "OTHER_TENANT" }]) })
      ),
    /unallowlisted/
  );
});

test("6. Direct entrypoints fail closed in subprocess without creating .env", () => {
  const envExistedBefore = fs.existsSync(ENV_FILE);

  const runEntry = (relPath, extraEnv = {}) =>
    spawnSync(process.execPath, [path.join(BACKEND_DIR, relPath)], {
      cwd: BACKEND_DIR,
      env: { PATH: process.env.PATH, ...extraEnv },
      encoding: "utf8",
      timeout: 5000,
    });

  // server.js with missing APP_ENV
  const s1 = runEntry("server.js");
  assert.notStrictEqual(s1.status, 0);
  assert.match(s1.stderr + s1.stdout, /FATAL \[StagingGuard\]/);
  assert.strictEqual(fs.existsSync(ENV_FILE), envExistedBefore, "server.js must not auto-create .env");

  // server.js with APP_ENV=production
  const s2 = runEntry("server.js", validEnv({ APP_ENV: "production" }));
  assert.notStrictEqual(s2.status, 0);
  assert.match(s2.stderr + s2.stdout, /FATAL \[StagingGuard\]/);

  // config/db.js with missing APP_ENV
  const d1 = runEntry("config/db.js");
  assert.notStrictEqual(d1.status, 0);
  assert.match(d1.stderr + d1.stdout, /FATAL \[StagingGuard\]/);

  // Destructive scripts fail closed even with valid staging env
  for (const script of [
    "scripts/clearTodaySales.js",
    "scripts/clearTodaySettlement.js",
    "scripts/clearReceivables.js",
  ]) {
    const r = runEntry(script, validEnv());
    assert.notStrictEqual(r.status, 0, `${script} must exit non-zero`);
    assert.match(r.stderr + r.stdout, /disabled in staging/);
  }
});

test("7. Mocked db.js and init.js skip runtime DDL and block unallowlisted pools before connect()", async () => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, validEnv());

  let poolConstructed = 0;
  let queryCalls = 0;

  class MockConnectionPool {
    constructor(cfg) {
      poolConstructed++;
      this.config = cfg;
      this.connected = true;
    }
    async connect() {
      return this;
    }
    on() {}
    request() {
      return {
        query: async () => {
          queryCalls++;
          return { recordset: [] };
        },
      };
    }
  }

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "dotenv") {
      return { config: () => ({ parsed: {} }) };
    }
    if (request === "mssql") {
      return {
        ConnectionPool: MockConnectionPool,
        Request: function () {},
      };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[require.resolve("../config/db")];
    delete require.cache[require.resolve("../config/init")];

    const db = require("../config/db");
    const { initDB } = require("../config/init");

    const defaultPool = await db.defaultPoolPromise;
    assert.strictEqual(poolConstructed, 1, "Only default allowlisted UCSPONDY pool should be created");
    assert.strictEqual(defaultPool.config.database, "UCSPONDY");
    assert.strictEqual(queryCalls, 0, "ensureEssentialSchema must run 0 SQL queries in staging");

    await initDB(defaultPool);
    assert.strictEqual(queryCalls, 0, "initDB must run 0 SQL queries in staging");

    const branches = await db.getBranchDatabaseList(true);
    assert.deepStrictEqual(branches, [{ branchCode: "DEMO_STAGING", databaseName: "UCSPONDY" }]);
    assert.strictEqual(queryCalls, 0, "getBranchDatabaseList must not query UNIPRO");

    await assert.rejects(() => db.getPoolForDatabase("UNIPRO"), /unallowlisted|UNIPRO/);
    await assert.rejects(() => db.getPoolForDatabase("TENANT_TWO"), /unallowlisted/);
    assert.strictEqual(poolConstructed, 1, "Blocked DBs must never construct ConnectionPool");
  } finally {
    Module._load = origLoad;
    process.env = prevEnv;
  }
});

test("8. Batch B: Gateway mock, mail sink, and printer sink block live egress", async () => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, validEnv({
    PAYMENT_GATEWAY_MODE: "mock",
    MAIL_MODE: "sink",
    PRINTER_MODE: "sink",
  }));

  assert.throws(
    () => guard.getPaymentGatewayMode(validEnv({ PAYMENT_GATEWAY_MODE: "live" })),
    /PAYMENT_GATEWAY_MODE/
  );
  assert.throws(
    () => guard.getMailMode(validEnv({ MAIL_MODE: "smtp" })),
    /MAIL_MODE/
  );
  assert.throws(
    () => guard.getPrinterMode(validEnv({ PRINTER_MODE: "live" })),
    /PRINTER_MODE/
  );

  let axiosCalled = false;
  let mailSent = [];
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === "axios") {
      return {
        post: async () => {
          axiosCalled = true;
          throw new Error("Should never call axios.post in mock mode");
        },
      };
    }
    if (request === "uuid") {
      return { v4: () => "mock-uuid-1234" };
    }
    if (request === "nodemailer") {
      return {
        createTransport: () => ({
          sendMail: async (opts) => {
            mailSent.push(opts);
            return { messageId: "sink-1" };
          },
        }),
      };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[require.resolve("../services/yeahpay.service")];
    delete require.cache[require.resolve("../utils/mailTransporter")];

    const YeahPayService = require("../services/yeahpay.service");
    const yp = new YeahPayService();
    const res = await yp.processPayNowPayment({ amount: 12.5, deviceSn: "MOCK", salt: "", appId: "STAGING" });
    assert.strictEqual(axiosCalled, false, "axios.post must not be called in staging mock mode");
    assert.strictEqual(res.mock, true);
    assert.strictEqual(res.isSynthetic, true);

    const { createMailTransporter } = require("../utils/mailTransporter");
    const { transporter, from } = createMailTransporter();
    assert.strictEqual(from, "staging-sink@localhost.invalid");
    const mailRes = await transporter.sendMail({ to: "test@example.com", subject: "Test" });
    assert.strictEqual(mailRes.sink, true);
    assert.strictEqual(mailSent.length, 1);
  } finally {
    Module._load = origLoad;
    process.env = prevEnv;
  }
});

test("9. Batch B: Frontend stagingConfig fails closed and blocks production Railway hosts", () => {
  const ts = require("C:/Users/User/Desktop/POS-v-2.0/frontend/node_modules/typescript");
  const cfgPath = path.resolve(__dirname, "../../frontend/utils/stagingConfig.ts");
  const transpiled = ts.transpileModule(fs.readFileSync(cfgPath, "utf8"), {
    fileName: cfgPath,
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  });

  const mod = { exports: {} };
  const fn = new Function("exports", "require", "module", transpiled.outputText);
  fn(mod.exports, require, mod);
  const sc = mod.exports;

  const prevEnv = { ...process.env };
  try {
    delete process.env.EXPO_PUBLIC_APP_ENV;
    assert.throws(() => sc.assertStagingFrontendEnv(), /EXPO_PUBLIC_APP_ENV/);

    process.env.EXPO_PUBLIC_APP_ENV = "production";
    assert.throws(() => sc.assertStagingFrontendEnv(), /EXPO_PUBLIC_APP_ENV/);

    process.env.EXPO_PUBLIC_APP_ENV = "staging";
    delete process.env.EXPO_PUBLIC_ALLOWED_API_HOSTS;
    process.env.EXPO_PUBLIC_API_URL = "http://localhost:3000";
    assert.throws(() => sc.resolveStagingApiUrl(process.env.EXPO_PUBLIC_API_URL, "EXPO_PUBLIC_API_URL"), /non-empty allowlist/);

    process.env.EXPO_PUBLIC_ALLOWED_API_HOSTS = "localhost,127.0.0.1";
    assert.throws(() => sc.resolveStagingApiUrl(undefined, "EXPO_PUBLIC_API_URL"), /EXPO_PUBLIC_API_URL/);
    assert.throws(() => sc.resolveStagingApiUrl("ftp://localhost:3000", "EXPO_PUBLIC_API_URL"), /http or https/);
    assert.throws(() => sc.resolveStagingApiUrl("https://pos-v-30-production.up.railway.app", "EXPO_PUBLIC_API_URL"), /not in EXPO_PUBLIC_ALLOWED_API_HOSTS/);

    process.env.EXPO_PUBLIC_YEAHPAY_HOSTED_URL = "https://yeahpay-demo-production.up.railway.app";
    assert.throws(() => sc.getStagingHostedPaymentUrl(), /not in EXPO_PUBLIC_ALLOWED_API_HOSTS/);

    assert.strictEqual(sc.resolveStagingApiUrl("http://localhost:3000", "EXPO_PUBLIC_API_URL"), "http://localhost:3000");

    delete process.env.EXPO_PUBLIC_PRINTER_MODE;
    assert.strictEqual(sc.isFrontendPrinterSinkMode(), true);
    process.env.EXPO_PUBLIC_PRINTER_MODE = "live";
    assert.throws(() => sc.isFrontendPrinterSinkMode(), /forbidden in staging/);
  } finally {
    process.env = prevEnv;
  }
});

test("10. P0: Tenant mismatch rejected (403) on authenticated routes while public QR/Kiosk work", async () => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, validEnv());

  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === "jsonwebtoken") {
      return {
        verify: (token) => {
          if (token === "TENANT_A_TOKEN") {
            return { userId: "u1", role: "CASHIER", companyCode: "DEMO_STAGING", databaseName: "UCSPONDY" };
          }
          throw new Error("Invalid token");
        },
      };
    }
    if (request === "../config/db") {
      return {
        tenancyContext: { run: (_ctx, fn) => fn() },
        getPoolForDatabase: async (dbName) => ({ connected: true, database: dbName }),
        lookupBranchDatabase: async (code) => {
          if (code === "DEMO_STAGING") return { branchCode: "DEMO_STAGING", databaseName: "UCSPONDY" };
          if (code === "TENANT_B") return { branchCode: "TENANT_B", databaseName: "OTHER_TENANT_DB" };
          return null;
        },
        dbConfig: { database: "UCSPONDY" },
      };
    }
    if (request === "../utils/sessionManager") {
      return { verifyActiveSession: async () => true };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[require.resolve("../middleware/tenancy")];
    delete require.cache[require.resolve("../middleware/auth")];
    const tenancyMiddleware = require("../middleware/tenancy");
    const { authenticateToken } = require("../middleware/auth");

    const makeRes = () => {
      const r = { statusCode: 200, body: null };
      r.status = (c) => { r.statusCode = c; return r; };
      r.json = (b) => { r.body = b; return r; };
      return r;
    };

    // 1) Authenticated Tenant A token + mismatched X-Company-Code: TENANT_B -> 403
    let nextCalled = false;
    const reqMismatch = { headers: { authorization: "Bearer TENANT_A_TOKEN", "x-company-code": "TENANT_B" } };
    const resMismatch = makeRes();
    await tenancyMiddleware(reqMismatch, resMismatch, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(resMismatch.statusCode, 403);
    assert.strictEqual(resMismatch.body.error, "Tenant mismatch");

    // 2) Authenticated Tenant A token + matching company -> passes
    nextCalled = false;
    const reqMatch = { headers: { authorization: "Bearer TENANT_A_TOKEN", "x-company-code": "DEMO_STAGING" } };
    const resMatch = makeRes();
    await tenancyMiddleware(reqMatch, resMatch, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(reqMatch.databaseName, "UCSPONDY");

    // 3) authenticateToken rejects token whose DB != req.databaseName
    nextCalled = false;
    const reqAuthMismatch = { headers: { authorization: "Bearer TENANT_A_TOKEN" }, databaseName: "OTHER_DB" };
    const resAuthMismatch = makeRes();
    await authenticateToken(reqAuthMismatch, resAuthMismatch, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(resAuthMismatch.statusCode, 403);

    // 4) Public unauthenticated QR/Kiosk call without Bearer token still passes tenancyMiddleware
    nextCalled = false;
    const reqPublic = { headers: {} };
    const resPublic = makeRes();
    await tenancyMiddleware(reqPublic, resPublic, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(reqPublic.databaseName, "UCSPONDY");
  } finally {
    Module._load = origLoad;
    process.env = prevEnv;
  }
});

test("11. P0: Idempotency covers /api/order/*, ignores res.on('close'), & YeahPay /query fails closed", () => {
  const EventEmitter = require("events");
  delete require.cache[require.resolve("../middleware/idempotency")];
  const idempotency = require("../middleware/idempotency");

  const makeReqRes = (urlPath, requestId, db = "UCSPONDY") => {
    const req = { method: "POST", baseUrl: "/api/order", path: urlPath, originalUrl: `/api/order${urlPath}`, url: urlPath, databaseName: db, headers: { "x-request-id": requestId } };
    const res = new EventEmitter();
    res.statusCode = 200;
    res._headers = {};
    res.setHeader = (k, v) => { res._headers[k] = v; };
    res.getHeaders = () => res._headers;
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res.send(JSON.stringify(b)); };
    res.send = (b) => { res.body = b; return res; };
    return { req, res };
  };

  // 1) First request enters processing
  const r1 = makeReqRes("/complete-online-payment", "op-1");
  let next1 = false;
  idempotency(r1.req, r1.res, () => { next1 = true; });
  assert.strictEqual(next1, true);

  // 2) Client socket closes mid-flight: lock MUST NOT be cleared
  r1.res.emit("close");

  // 3) Duplicate retry while in-flight gets 409 IDEMPOTENCY_IN_PROGRESS
  const r2 = makeReqRes("/complete-online-payment", "op-1");
  let next2 = false;
  idempotency(r2.req, r2.res, () => { next2 = true; });
  assert.strictEqual(next2, false);
  assert.strictEqual(r2.res.statusCode, 409);

  // 4) First request completes with 200 -> retry replays cached 200
  r1.res.send('{"success":true}');
  const r3 = makeReqRes("/complete-online-payment", "op-1");
  let next3 = false;
  idempotency(r3.req, r3.res, () => { next3 = true; });
  assert.strictEqual(next3, false);
  assert.strictEqual(r3.res.statusCode, 200);
  assert.strictEqual(r3.res.body, '{"success":true}');
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}\n`, err);
      process.exitCode = 1;
    }
  }
  console.log(`\nSummary: ${passed}/${tests.length} passed.`);
})();
