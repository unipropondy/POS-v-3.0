const crypto = require("crypto");

function getSql() {
  return require("mssql");
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => stableStringify(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(",") +
    "}"
  );
}

function hashPayload(body) {
  const canonical = stableStringify(body === undefined ? null : body);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function getActorScope(req) {
  const uid = req?.user?.id || req?.user?.userId;
  if (uid) return `USER:${String(uid).trim()}`;
  return "ANON";
}

/**
 * Acquire a durable operation lock in dbo.ApiIdempotencyKeys.
 * Never deletes active IN_PROGRESS locks or auto-reexecutes UNKNOWN outcomes.
 */
async function acquireOperation({
  pool,
  tenantDb,
  method,
  routePath,
  idempotencyKey,
  actorScope,
  payloadHash,
  ttlHours = 24,
}) {
  const sql = getSql();
  const ownerToken = crypto.randomUUID();
  const tx = new sql.Transaction(pool);
  await tx.begin();

  try {
    const req = new sql.Request(tx)
      .input("TenantDb", sql.NVarChar(64), tenantDb)
      .input("Method", sql.NVarChar(10), method)
      .input("RoutePath", sql.NVarChar(200), routePath)
      .input("IdempotencyKey", sql.NVarChar(128), idempotencyKey)
      .input("ActorScope", sql.NVarChar(128), actorScope)
      .input("PayloadHash", sql.Char(64), payloadHash)
      .input("OwnerToken", sql.NVarChar(64), ownerToken)
      .input("TtlHours", sql.Int, ttlHours);

    const existing = await req.query(`
      SELECT TOP 1
        [PayloadHash], [ActorScope], [State], [StatusCode], [ResponseBody], [OwnerToken]
      FROM [dbo].[ApiIdempotencyKeys] WITH (UPDLOCK, HOLDLOCK)
      WHERE [TenantDb] = @TenantDb
        AND [Method] = @Method
        AND [RoutePath] = @RoutePath
        AND [IdempotencyKey] = @IdempotencyKey
    `);

    if (existing.recordset && existing.recordset.length > 0) {
      const row = existing.recordset[0];

      if (row.ActorScope !== actorScope) {
        await tx.rollback();
        return {
          action: "FORBIDDEN_ACTOR",
          statusCode: 403,
          code: "IDEMPOTENCY_ACTOR_MISMATCH",
          error: "Idempotency key belongs to a different authenticated actor.",
        };
      }

      if (row.PayloadHash !== payloadHash) {
        await tx.rollback();
        return {
          action: "PAYLOAD_MISMATCH",
          statusCode: 422,
          code: "PAYLOAD_MISMATCH",
          error: "Idempotency key reused with a different request payload.",
        };
      }

      if (row.State === "COMMITTED") {
        await tx.commit();
        let parsedBody = row.ResponseBody;
        if (typeof parsedBody === "string") {
          try {
            parsedBody = JSON.parse(parsedBody);
          } catch (_) {}
        }
        return {
          action: "REPLAY",
          statusCode: row.StatusCode || 200,
          responseBody: parsedBody,
        };
      }

      if (row.State === "IN_PROGRESS") {
        await tx.rollback();
        return {
          action: "IN_PROGRESS",
          statusCode: 409,
          code: "IDEMPOTENCY_IN_PROGRESS",
          error: "Request is already in progress. Do not submit a duplicate.",
        };
      }

      if (row.State === "UNKNOWN") {
        await tx.rollback();
        return {
          action: "UNKNOWN",
          statusCode: 409,
          code: "IDEMPOTENCY_OUTCOME_UNKNOWN",
          error: "Previous operation outcome is unconfirmed; reconcile before retrying.",
        };
      }

      if (row.State === "ROLLED_BACK") {
        const reacquire = await new sql.Request(tx)
          .input("TenantDb", sql.NVarChar(64), tenantDb)
          .input("Method", sql.NVarChar(10), method)
          .input("RoutePath", sql.NVarChar(200), routePath)
          .input("IdempotencyKey", sql.NVarChar(128), idempotencyKey)
          .input("OwnerToken", sql.NVarChar(64), ownerToken)
          .input("TtlHours", sql.Int, ttlHours)
          .query(`
            UPDATE [dbo].[ApiIdempotencyKeys]
            SET [State] = 'IN_PROGRESS',
                [OwnerToken] = @OwnerToken,
                [UpdatedAt] = SYSUTCDATETIME(),
                [ExpiresAt] = DATEADD(HOUR, @TtlHours, SYSUTCDATETIME())
            WHERE [TenantDb] = @TenantDb
              AND [Method] = @Method
              AND [RoutePath] = @RoutePath
              AND [IdempotencyKey] = @IdempotencyKey
              AND [State] = 'ROLLED_BACK'
          `);
        if (!reacquire.rowsAffected || reacquire.rowsAffected[0] !== 1) {
          await tx.rollback();
          return {
            action: "IN_PROGRESS",
            statusCode: 409,
            code: "IDEMPOTENCY_IN_PROGRESS",
            error: "Concurrent retry already re-acquired this operation.",
          };
        }
        await tx.commit();
        return { action: "ACQUIRED", ownerToken };
      }

      await tx.rollback();
      return {
        action: "UNKNOWN",
        statusCode: 409,
        code: "IDEMPOTENCY_OUTCOME_UNKNOWN",
        error: `Unexpected operation state "${row.State}".`,
      };
    }

    await new sql.Request(tx)
      .input("TenantDb", sql.NVarChar(64), tenantDb)
      .input("Method", sql.NVarChar(10), method)
      .input("RoutePath", sql.NVarChar(200), routePath)
      .input("IdempotencyKey", sql.NVarChar(128), idempotencyKey)
      .input("ActorScope", sql.NVarChar(128), actorScope)
      .input("PayloadHash", sql.Char(64), payloadHash)
      .input("OwnerToken", sql.NVarChar(64), ownerToken)
      .input("TtlHours", sql.Int, ttlHours)
      .query(`
        INSERT INTO [dbo].[ApiIdempotencyKeys] (
          [TenantDb], [Method], [RoutePath], [IdempotencyKey],
          [ActorScope], [PayloadHash], [State], [OwnerToken],
          [CreatedAt], [UpdatedAt], [ExpiresAt]
        ) VALUES (
          @TenantDb, @Method, @RoutePath, @IdempotencyKey,
          @ActorScope, @PayloadHash, 'IN_PROGRESS', @OwnerToken,
          SYSUTCDATETIME(), SYSUTCDATETIME(), DATEADD(HOUR, @TtlHours, SYSUTCDATETIME())
        )
      `);

    await tx.commit();
    return { action: "ACQUIRED", ownerToken };
  } catch (err) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw err;
  }
}

/**
 * Atomically persist COMMITTED idempotency outcome + DomainOutbox events inside caller's SQL transaction.
 */
async function commitOperationInTx({
  transaction,
  tenantDb,
  method,
  routePath,
  idempotencyKey,
  actorScope,
  ownerToken,
  statusCode = 200,
  responseBody,
  outboxEvents = [],
}) {
  const sql = getSql();
  const serialized =
    typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody);

  const upd = await new sql.Request(transaction)
    .input("TenantDb", sql.NVarChar(64), tenantDb)
    .input("Method", sql.NVarChar(10), method)
    .input("RoutePath", sql.NVarChar(200), routePath)
    .input("IdempotencyKey", sql.NVarChar(128), idempotencyKey)
    .input("ActorScope", sql.NVarChar(128), actorScope)
    .input("OwnerToken", sql.NVarChar(64), ownerToken)
    .input("StatusCode", sql.Int, statusCode)
    .input("ResponseBody", sql.NVarChar(sql.MAX), serialized)
    .query(`
      UPDATE [dbo].[ApiIdempotencyKeys]
      SET [State] = 'COMMITTED',
          [StatusCode] = @StatusCode,
          [ResponseBody] = @ResponseBody,
          [UpdatedAt] = SYSUTCDATETIME()
      WHERE [TenantDb] = @TenantDb
        AND [Method] = @Method
        AND [RoutePath] = @RoutePath
        AND [IdempotencyKey] = @IdempotencyKey
        AND [ActorScope] = @ActorScope
        AND [OwnerToken] = @OwnerToken
        AND [State] = 'IN_PROGRESS'
    `);

  if (!upd.rowsAffected || upd.rowsAffected[0] !== 1) {
    const err = new Error("Stale or invalid operation ownership token during commit.");
    err.code = "STALE_OPERATION_OWNER";
    throw err;
  }

  for (const evt of outboxEvents) {
    const dedupKey = evt.deduplicationKey
      ? String(evt.deduplicationKey)
      : `${String(evt.aggregateType || "DOMAIN")}:${String(evt.aggregateId)}:${String(evt.eventType)}:${String(idempotencyKey)}`;
    await new sql.Request(transaction)
      .input("TenantDb", sql.NVarChar(64), tenantDb)
      .input("EventType", sql.NVarChar(64), String(evt.eventType))
      .input("AggregateId", sql.NVarChar(100), String(evt.aggregateId))
      .input("DeduplicationKey", sql.NVarChar(150), dedupKey)
      .input("PayloadJson", sql.NVarChar(sql.MAX), JSON.stringify(evt.payload || {}))
      .query(`
        IF NOT EXISTS (
          SELECT 1 FROM [dbo].[DomainOutbox] WITH (UPDLOCK, HOLDLOCK)
          WHERE [TenantDb] = @TenantDb
            AND [EventType] = @EventType
            AND [DeduplicationKey] = @DeduplicationKey
        )
        INSERT INTO [dbo].[DomainOutbox] (
          [TenantDb], [EventType], [AggregateId], [DeduplicationKey], [PayloadJson], [Status]
        ) VALUES (
          @TenantDb, @EventType, @AggregateId, @DeduplicationKey, @PayloadJson, N'PENDING'
        )
      `);
  }
}

/**
 * Mark an unconfirmed or cleanly rolled-back operation only if caller still owns IN_PROGRESS lock.
 */
async function markOperationOutcome({
  pool,
  tenantDb,
  method,
  routePath,
  idempotencyKey,
  actorScope,
  ownerToken,
  state,
}) {
  const sql = getSql();
  if (state !== "ROLLED_BACK" && state !== "UNKNOWN") {
    throw new Error(`Invalid non-commit outcome state: ${state}`);
  }
  const res = await pool
    .request()
    .input("TenantDb", sql.NVarChar(64), tenantDb)
    .input("Method", sql.NVarChar(10), method)
    .input("RoutePath", sql.NVarChar(200), routePath)
    .input("IdempotencyKey", sql.NVarChar(128), idempotencyKey)
    .input("ActorScope", sql.NVarChar(128), actorScope)
    .input("OwnerToken", sql.NVarChar(64), ownerToken)
    .input("State", sql.NVarChar(24), state)
    .query(`
      UPDATE [dbo].[ApiIdempotencyKeys]
      SET [State] = @State,
          [UpdatedAt] = SYSUTCDATETIME()
      WHERE [TenantDb] = @TenantDb
        AND [Method] = @Method
        AND [RoutePath] = @RoutePath
        AND [IdempotencyKey] = @IdempotencyKey
        AND [ActorScope] = @ActorScope
        AND [OwnerToken] = @OwnerToken
        AND [State] = 'IN_PROGRESS'
    `);
  return !!(res.rowsAffected && res.rowsAffected[0] === 1);
}

module.exports = {
  stableStringify,
  hashPayload,
  getActorScope,
  acquireOperation,
  commitOperationInTx,
  markOperationOutcome,
};
