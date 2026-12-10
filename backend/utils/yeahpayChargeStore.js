const crypto = require("crypto");
const { hashPayload } = require("./durableIdempotency");

function getSql() {
  return require("mssql");
}

function getTenantDb(req) {
  return String(req?.databaseName || "DEFAULT").trim().toUpperCase();
}

/**
 * Persist a server-validated YeahPay terminal charge in dbo.ApiIdempotencyKeys
 * (Method = 'YEAHPAY', RoutePath = '/terminal-charge', IdempotencyKey = bizOrderId).
 */
async function recordYeahPayCharge({
  pool,
  tenantDb = "DEFAULT",
  bizOrderId,
  referenceNo = null,
  amount,
  deviceSn = "",
  tableId = "",
  orderId = "",
  method = "YEAHPAY PAYNOW",
  status = "CHARGED",
}) {
  if (!pool || !bizOrderId) return null;
  const sql = getSql();
  const normalizedKey = String(bizOrderId).trim();
  const normalizedTenant = String(tenantDb || "DEFAULT").trim().toUpperCase();
  const payload = {
    bizOrderId: normalizedKey,
    referenceNo: referenceNo ? String(referenceNo).trim() : null,
    amount: Number(Number(amount || 0).toFixed(2)),
    deviceSn: String(deviceSn || "").trim(),
    tableId: String(tableId || "").trim().toLowerCase(),
    orderId: String(orderId || "").trim(),
    method: String(method || "YEAHPAY PAYNOW").trim().toUpperCase(),
    status,
  };
  const payloadHash = hashPayload({
    bizOrderId: payload.bizOrderId,
    amount: payload.amount,
    deviceSn: payload.deviceSn,
    method: payload.method,
  });
  const serialized = JSON.stringify(payload);
  const ownerToken = crypto.randomUUID();

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const existing = await new sql.Request(tx)
      .input("TenantDb", sql.NVarChar(64), normalizedTenant)
      .input("IdempotencyKey", sql.NVarChar(128), normalizedKey)
      .query(`
        SELECT TOP 1 [State], [ResponseBody]
        FROM [dbo].[ApiIdempotencyKeys] WITH (UPDLOCK, HOLDLOCK)
        WHERE [TenantDb] = @TenantDb
          AND [Method] = 'YEAHPAY'
          AND [RoutePath] = '/terminal-charge'
          AND [IdempotencyKey] = @IdempotencyKey
      `);

    if (existing.recordset.length > 0) {
      await new sql.Request(tx)
        .input("TenantDb", sql.NVarChar(64), normalizedTenant)
        .input("IdempotencyKey", sql.NVarChar(128), normalizedKey)
        .input("ResponseBody", sql.NVarChar(sql.MAX), serialized)
        .query(`
          UPDATE [dbo].[ApiIdempotencyKeys]
          SET [State] = 'COMMITTED',
              [StatusCode] = 200,
              [ResponseBody] = @ResponseBody,
              [UpdatedAt] = SYSUTCDATETIME()
          WHERE [TenantDb] = @TenantDb
            AND [Method] = 'YEAHPAY'
            AND [RoutePath] = '/terminal-charge'
            AND [IdempotencyKey] = @IdempotencyKey
        `);
    } else {
      await new sql.Request(tx)
        .input("TenantDb", sql.NVarChar(64), normalizedTenant)
        .input("IdempotencyKey", sql.NVarChar(128), normalizedKey)
        .input("ActorScope", sql.NVarChar(128), payload.deviceSn || "TERMINAL")
        .input("PayloadHash", sql.Char(64), payloadHash)
        .input("OwnerToken", sql.NVarChar(64), ownerToken)
        .input("ResponseBody", sql.NVarChar(sql.MAX), serialized)
        .query(`
          INSERT INTO [dbo].[ApiIdempotencyKeys] (
            [TenantDb], [Method], [RoutePath], [IdempotencyKey],
            [ActorScope], [PayloadHash], [State], [StatusCode], [ResponseBody],
            [OwnerToken], [CreatedAt], [UpdatedAt], [ExpiresAt]
          ) VALUES (
            @TenantDb, 'YEAHPAY', '/terminal-charge', @IdempotencyKey,
            @ActorScope, @PayloadHash, 'COMMITTED', 200, @ResponseBody,
            @OwnerToken, SYSUTCDATETIME(), SYSUTCDATETIME(), DATEADD(HOUR, 168, SYSUTCDATETIME())
          )
        `);
    }

    await tx.commit();
    return payload;
  } catch (err) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw err;
  }
}

/**
 * Look up a previously recorded YeahPay terminal charge by bizOrderId.
 */
async function lookupYeahPayCharge({ pool, tenantDb = "DEFAULT", bizOrderId }) {
  if (!pool || !bizOrderId) return null;
  const sql = getSql();
  const normalizedKey = String(bizOrderId).trim();
  const normalizedTenant = String(tenantDb || "DEFAULT").trim().toUpperCase();

  const res = await pool
    .request()
    .input("TenantDb", sql.NVarChar(64), normalizedTenant)
    .input("IdempotencyKey", sql.NVarChar(128), normalizedKey)
    .query(`
      SELECT TOP 1 [State], [StatusCode], [ResponseBody]
      FROM [dbo].[ApiIdempotencyKeys] WITH (NOLOCK)
      WHERE [TenantDb] = @TenantDb
        AND [Method] = 'YEAHPAY'
        AND [RoutePath] = '/terminal-charge'
        AND [IdempotencyKey] = @IdempotencyKey
        AND [State] = 'COMMITTED'
    `);

  if (!res.recordset || res.recordset.length === 0) return null;
  try {
    return JSON.parse(res.recordset[0].ResponseBody);
  } catch (_) {
    return null;
  }
}

/**
 * Check or acquire a durable settlement lock for a YeahPay payment identity inside an active SQL transaction.
 * Ensures two different tabs / X-Request-IDs cannot settle the same YeahPay payment twice.
 */
async function acquireYeahPaySettlementInTx({
  transaction,
  tenantDb = "DEFAULT",
  bizOrderId,
  orderId = "",
  amount = 0,
}) {
  if (!transaction || !bizOrderId) return { action: "SKIP" };
  const sql = getSql();
  const normalizedKey = String(bizOrderId).trim();
  const normalizedTenant = String(tenantDb || "DEFAULT").trim().toUpperCase();
  const payloadHash = hashPayload({
    bizOrderId: normalizedKey,
    orderId: String(orderId || "").trim(),
    amount: Number(Number(amount || 0).toFixed(2)),
  });

  const existing = await new sql.Request(transaction)
    .input("TenantDb", sql.NVarChar(64), normalizedTenant)
    .input("IdempotencyKey", sql.NVarChar(128), normalizedKey)
    .query(`
      SELECT TOP 1 [State], [PayloadHash], [StatusCode], [ResponseBody]
      FROM [dbo].[ApiIdempotencyKeys] WITH (UPDLOCK, HOLDLOCK)
      WHERE [TenantDb] = @TenantDb
        AND [Method] = 'YP_SETTLE'
        AND [RoutePath] = '/api/sales/save'
        AND [IdempotencyKey] = @IdempotencyKey
    `);

  if (existing.recordset.length > 0) {
    const row = existing.recordset[0];
    let parsedBody = null;
    try {
      parsedBody = row.ResponseBody ? JSON.parse(row.ResponseBody) : null;
    } catch (_) {}

    if (row.PayloadHash !== payloadHash) {
      return {
        action: "CONFLICT",
        statusCode: 409,
        code: "PAYMENT_IDENTITY_CONFLICT",
        error: `YeahPay payment ${normalizedKey} was already used for a different order or amount.`,
      };
    }

    if (row.State === "COMMITTED" && parsedBody) {
      return {
        action: "REPLAY",
        statusCode: row.StatusCode || 200,
        responseBody: { ...parsedBody, isDuplicatePrevented: true },
      };
    }

    return {
      action: "CONFLICT",
      statusCode: 409,
      code: "PAYMENT_SETTLEMENT_IN_PROGRESS",
      error: `YeahPay payment ${normalizedKey} is already being finalized.`,
    };
  }

  return { action: "PROCEED", payloadHash };
}

/**
 * Commit a YeahPay settlement record inside the caller's SQL transaction.
 */
async function commitYeahPaySettlementInTx({
  transaction,
  tenantDb = "DEFAULT",
  bizOrderId,
  payloadHash,
  responseBody,
}) {
  if (!transaction || !bizOrderId) return;
  const sql = getSql();
  const normalizedKey = String(bizOrderId).trim();
  const normalizedTenant = String(tenantDb || "DEFAULT").trim().toUpperCase();
  const ownerToken = crypto.randomUUID();
  const serialized = JSON.stringify(responseBody);

  await new sql.Request(transaction)
    .input("TenantDb", sql.NVarChar(64), normalizedTenant)
    .input("IdempotencyKey", sql.NVarChar(128), normalizedKey)
    .input("PayloadHash", sql.Char(64), payloadHash)
    .input("OwnerToken", sql.NVarChar(64), ownerToken)
    .input("ResponseBody", sql.NVarChar(sql.MAX), serialized)
    .query(`
      INSERT INTO [dbo].[ApiIdempotencyKeys] (
        [TenantDb], [Method], [RoutePath], [IdempotencyKey],
        [ActorScope], [PayloadHash], [State], [StatusCode], [ResponseBody],
        [OwnerToken], [CreatedAt], [UpdatedAt], [ExpiresAt]
      ) VALUES (
        @TenantDb, 'YP_SETTLE', '/api/sales/save', @IdempotencyKey,
        'YEAHPAY', @PayloadHash, 'COMMITTED', 200, @ResponseBody,
        @OwnerToken, SYSUTCDATETIME(), SYSUTCDATETIME(), DATEADD(HOUR, 168, SYSUTCDATETIME())
      )
    `);
}

module.exports = {
  getTenantDb,
  recordYeahPayCharge,
  lookupYeahPayCharge,
  acquireYeahPaySettlementInTx,
  commitYeahPaySettlementInTx,
};
