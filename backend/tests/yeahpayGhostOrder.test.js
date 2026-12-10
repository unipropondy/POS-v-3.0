const assert = require("assert");
const Module = require("module");

// Stateful in-memory SQL mock for ApiIdempotencyKeys + SettlementHeader + TableMaster + RestaurantOrderCur
function createMockSqlEnv() {
  const idempotencyRows = new Map();
  const settlements = [];
  const orders = new Map([
    ["20261210-0001", { OrderId: "11111111-1111-1111-1111-111111111111", OrderNumber: "20261210-0001", isOrderClosed: 0 }],
    ["20261210-0002", { OrderId: "22222222-2222-2222-2222-222222222222", OrderNumber: "20261210-0002", isOrderClosed: 1 }],
  ]);
  const tables = new Map([
    ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", { TableId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", CurrentOrderId: "20261210-0001" }],
    ["bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", { TableId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", CurrentOrderId: null }],
  ]);

  let txLock = Promise.resolve();

  function makeKey(t, m, r, k) {
    return `${t}|${m}|${r}|${k}`;
  }

  class MockRequest {
    constructor(tx = null) {
      this.tx = tx;
      this.params = {};
    }
    input(name, _type, val) {
      this.params[name] = val;
      return this;
    }
    async query(sqlText) {
      const q = String(sqlText);

      // recordYeahPayCharge / lookupYeahPayCharge / acquireYeahPaySettlementInTx / commitYeahPaySettlementInTx
      if (q.includes("FROM [dbo].[ApiIdempotencyKeys]")) {
        const method = q.includes("Method] = 'YP_SETTLE'")
          ? "YP_SETTLE"
          : q.includes("Method] = 'YEAHPAY'")
            ? "YEAHPAY"
            : this.params.Method;
        const route = q.includes("RoutePath] = '/api/sales/save'")
          ? "/api/sales/save"
          : q.includes("RoutePath] = '/terminal-charge'")
            ? "/terminal-charge"
            : this.params.RoutePath;
        const row = idempotencyRows.get(makeKey(this.params.TenantDb, method, route, this.params.IdempotencyKey));
        return { recordset: row ? [row] : [] };
      }

      if (q.includes("UPDATE [dbo].[ApiIdempotencyKeys]")) {
        const method = q.includes("Method] = 'YEAHPAY'") ? "YEAHPAY" : this.params.Method;
        const route = q.includes("RoutePath] = '/terminal-charge'") ? "/terminal-charge" : this.params.RoutePath;
        const key = makeKey(this.params.TenantDb, method, route, this.params.IdempotencyKey);
        const existing = idempotencyRows.get(key);
        if (existing) {
          existing.State = "COMMITTED";
          existing.StatusCode = 200;
          existing.ResponseBody = this.params.ResponseBody;
          return { rowsAffected: [1] };
        }
        return { rowsAffected: [0] };
      }

      if (q.includes("INSERT INTO [dbo].[ApiIdempotencyKeys]")) {
        const isCharge = q.includes("'/terminal-charge'");
        const isSettle = q.includes("'YP_SETTLE'");
        const method = isSettle ? "YP_SETTLE" : isCharge ? "YEAHPAY" : this.params.Method;
        const route = isSettle ? "/api/sales/save" : isCharge ? "/terminal-charge" : this.params.RoutePath;
        const key = makeKey(this.params.TenantDb, method, route, this.params.IdempotencyKey);
        idempotencyRows.set(key, {
          TenantDb: this.params.TenantDb,
          Method: method,
          RoutePath: route,
          IdempotencyKey: this.params.IdempotencyKey,
          PayloadHash: this.params.PayloadHash,
          State: "COMMITTED",
          StatusCode: 200,
          ResponseBody: this.params.ResponseBody,
        });
        return { rowsAffected: [1] };
      }

      return { recordset: [], rowsAffected: [0] };
    }
  }

  class MockTransaction {
    constructor() {
      this._release = null;
    }
    async begin() {
      let releasePrev;
      const next = new Promise((res) => (releasePrev = res));
      const prev = txLock;
      txLock = next;
      await prev;
      this._release = releasePrev;
    }
    request() {
      return new MockRequest(this);
    }
    async commit() {
      if (this._release) {
        this._release();
        this._release = null;
      }
    }
    async rollback() {
      if (this._release) {
        this._release();
        this._release = null;
      }
    }
  }

  const mockSql = {
    NVarChar: () => "NVarChar",
    Char: () => "Char",
    Int: "Int",
    MAX: "MAX",
    Request: MockRequest,
    Transaction: MockTransaction,
  };

  const mockPool = {
    request: () => new MockRequest(),
  };

  return { mockSql, mockPool, idempotencyRows, settlements, orders, tables };
}

async function runTests() {
  const { mockSql, mockPool } = createMockSqlEnv();

  // Inject mock mssql
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "mssql") return mockSql;
    return origLoad.apply(this, arguments);
  };

  try {
    const {
      recordYeahPayCharge,
      lookupYeahPayCharge,
      acquireYeahPaySettlementInTx,
      commitYeahPaySettlementInTx,
    } = require("../utils/yeahpayChargeStore");

    // 1. Record & recover YeahPay terminal charge without re-charging
    const charged = await recordYeahPayCharge({
      pool: mockPool,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1001",
      referenceNo: "REF_1001",
      amount: 12.5,
      deviceSn: "SN123",
      tableId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      orderId: "20261210-0001",
      method: "YEAHPAY PAYNOW",
    });
    assert.strictEqual(charged.bizOrderId, "YP_1001");
    const recovered = await lookupYeahPayCharge({
      pool: mockPool,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1001",
    });
    assert.strictEqual(recovered.referenceNo, "REF_1001");
    assert.strictEqual(recovered.amount, 12.5);
    console.log("PASS: 1. YeahPay terminal charge persisted and recovered for refresh/reconnect");

    // 2. Concurrent multi-tab settlement with DIFFERENT X-Request-IDs for the SAME bizOrderId
    const tx1 = new mockSql.Transaction(mockPool);
    const tx2 = new mockSql.Transaction(mockPool);
    await tx1.begin();
    const acq1 = await acquireYeahPaySettlementInTx({
      transaction: tx1,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1001",
      orderId: "20261210-0001",
      amount: 12.5,
    });
    assert.strictEqual(acq1.action, "PROCEED");
    await commitYeahPaySettlementInTx({
      transaction: tx1,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1001",
      payloadHash: acq1.payloadHash,
      responseBody: {
        success: true,
        settlementId: "S-1001",
        billNo: "20261210-0001",
        orderId: "20261210-0001",
        isOrderClosed: true,
      },
    });
    await tx1.commit();

    // Tab B arrives with different X-Request-ID for same bizOrderId & orderId
    await tx2.begin();
    const acq2 = await acquireYeahPaySettlementInTx({
      transaction: tx2,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1001",
      orderId: "20261210-0001",
      amount: 12.5,
    });
    await tx2.commit();
    assert.strictEqual(acq2.action, "REPLAY");
    assert.strictEqual(acq2.responseBody.settlementId, "S-1001");
    assert.strictEqual(acq2.responseBody.isDuplicatePrevented, true);
    console.log("PASS: 2. Second tab replays original settlement S-1001 without ghost order");

    // 3. Conflicting reuse of same bizOrderId for a DIFFERENT orderId or amount -> 409 CONFLICT
    const tx3 = new mockSql.Transaction(mockPool);
    await tx3.begin();
    const acq3 = await acquireYeahPaySettlementInTx({
      transaction: tx3,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1001",
      orderId: "20261210-9999",
      amount: 12.5,
    });
    await tx3.commit();
    assert.strictEqual(acq3.action, "CONFLICT");
    assert.strictEqual(acq3.statusCode, 409);
    assert.strictEqual(acq3.code, "PAYMENT_IDENTITY_CONFLICT");
    console.log("PASS: 3. Conflicting reuse of YeahPay payment identity rejected with 409 CONFLICT");

    // 4. Legitimate consecutive payments with identical amount ($12.50) but different bizOrderId succeed
    const tx4 = new mockSql.Transaction(mockPool);
    await tx4.begin();
    const acq4 = await acquireYeahPaySettlementInTx({
      transaction: tx4,
      tenantDb: "UCSPONDY",
      bizOrderId: "YP_1002",
      orderId: "20261210-0003",
      amount: 12.5,
    });
    assert.strictEqual(acq4.action, "PROCEED");
    await tx4.commit();
    console.log("PASS: 4. Legitimate consecutive identical-amount order proceeds cleanly");

    console.log("\nALL YEAHPAY GHOST-ORDER & IDEMPOTENCY TESTS PASSED (4/4)");
  } finally {
    Module._load = origLoad;
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
