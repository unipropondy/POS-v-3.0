const crypto = require("crypto");
const { hashPayload, getActorScope } = require("../utils/durableIdempotency");

// Containment-only RAM map when durable SQL table is not active for a route.
// Rules enforced:
// 1. NEVER delete active IN_PROGRESS locks on 5xx, TTL expiry, or res.on('close').
// 2. Ownership token (ownerToken) prevents stale handlers overwriting newer states.
// 3. PayloadHash + authenticated actorScope bound to key (422 on mismatch, 403 on wrong actor).
// 4. Ambiguous outcomes (5xx / finish-without-send) transition ONLY to UNKNOWN (never deleted).
const processedRequests = new Map();
const RESOLVED_TTL_MS = 5 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [key, value] of processedRequests.entries()) {
    // Only expire already-COMMITTED/ROLLED_BACK records; NEVER auto-expire IN_PROGRESS or UNKNOWN
    if (
      (value.state === "COMMITTED" || value.state === "ROLLED_BACK") &&
      now - value.timestamp > RESOLVED_TTL_MS
    ) {
      processedRequests.delete(key);
    }
  }
}, RESOLVED_TTL_MS).unref();

module.exports = function idempotencyMiddleware(req, res, next) {
  if (req.idempotencyContext) {
    return next();
  }
  const rawRequestId = req.headers["x-request-id"] || req.headers["X-Request-ID"];
  const requestId = typeof rawRequestId === "string" ? rawRequestId.trim() : "";

  if (!requestId || ["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return next();
  }

  const tenantDb = String(req.databaseName || "DEFAULT").trim().toUpperCase();
  const routePath = String(req.baseUrl || "") + String(req.path || "");
  const actorScope = getActorScope(req);
  const payloadHash = hashPayload(req.body);
  const scopedKey = `${tenantDb}:${req.method}:${routePath}:${requestId}`;

  if (processedRequests.has(scopedKey)) {
    const record = processedRequests.get(scopedKey);

    if (record.actorScope !== actorScope) {
      return res.status(403).json({
        error: "Idempotency key belongs to a different authenticated actor.",
        code: "IDEMPOTENCY_ACTOR_MISMATCH",
      });
    }

    if (record.payloadHash !== payloadHash) {
      return res.status(422).json({
        error: "Idempotency key reused with a different request payload.",
        code: "PAYLOAD_MISMATCH",
      });
    }

    if (record.state === "IN_PROGRESS") {
      return res.status(409).json({
        error: "Request is already processing. Please try again.",
        code: "IDEMPOTENCY_IN_PROGRESS",
        state: "IN_PROGRESS",
      });
    }

    if (record.state === "UNKNOWN") {
      return res.status(409).json({
        error: "Previous operation outcome is unconfirmed; reconcile before retrying.",
        code: "IDEMPOTENCY_OUTCOME_UNKNOWN",
        state: "UNKNOWN",
      });
    }

    if (record.state === "COMMITTED") {
      res.status(record.response.status);
      Object.entries(record.response.headers || {}).forEach(([key, val]) => {
        if (key.toLowerCase() !== "content-length") {
          res.setHeader(key, val);
        }
      });
      return res.send(record.response.body);
    }
    // Only ROLLED_BACK may re-enter below with a fresh ownerToken
  }

  const ownerToken = crypto.randomUUID();
  const startTs = Date.now();
  processedRequests.set(scopedKey, {
    state: "IN_PROGRESS",
    ownerToken,
    actorScope,
    payloadHash,
    timestamp: startTs,
    managedByRoute: false,
  });

  // Expose explicit transition controls for route handlers (e.g., pre-commit rollback)
  req.idempotencyContext = {
    scopedKey,
    ownerToken,
    actorScope,
    payloadHash,
    tenantDb,
    routePath,
    requestId,
    markRouteManaged: () => {
      const cur = processedRequests.get(scopedKey);
      if (cur && cur.ownerToken === ownerToken) {
        cur.managedByRoute = true;
      }
    },
    markCommitted: (statusCode, body) => {
      const cur = processedRequests.get(scopedKey);
      if (cur && cur.ownerToken === ownerToken && cur.state === "IN_PROGRESS") {
        processedRequests.set(scopedKey, {
          state: "COMMITTED",
          ownerToken,
          actorScope,
          payloadHash,
          timestamp: Date.now(),
          response: { status: statusCode || 200, headers: {}, body },
        });
      }
    },
    markRolledBack: () => {
      const cur = processedRequests.get(scopedKey);
      if (cur && cur.ownerToken === ownerToken && cur.state === "IN_PROGRESS") {
        processedRequests.set(scopedKey, {
          state: "ROLLED_BACK",
          ownerToken,
          actorScope,
          payloadHash,
          timestamp: Date.now(),
        });
      }
    },
    markUnknown: () => {
      const cur = processedRequests.get(scopedKey);
      if (cur && cur.ownerToken === ownerToken && cur.state === "IN_PROGRESS") {
        processedRequests.set(scopedKey, {
          state: "UNKNOWN",
          ownerToken,
          actorScope,
          payloadHash,
          timestamp: Date.now(),
        });
      }
    },
  };

  const originalSend = res.send;
  let captured = false;

  res.send = function (body) {
    captured = true;
    const statusCode = res.statusCode;
    const cur = processedRequests.get(scopedKey);

    // Only the active owner may update state
    if (cur && cur.ownerToken === ownerToken && cur.state === "IN_PROGRESS") {
      if (cur.managedByRoute) {
        if (statusCode >= 500) {
          processedRequests.set(scopedKey, {
            state: "UNKNOWN",
            ownerToken,
            actorScope,
            payloadHash,
            timestamp: Date.now(),
          });
        } else if (statusCode >= 400 && statusCode < 500) {
          // Route-managed durable SQL layer returned 403/409/422; release transient RAM lock
          processedRequests.delete(scopedKey);
        }
      } else if (statusCode >= 300 && statusCode < 400) {
        // 3xx redirects are not terminal operations
        processedRequests.delete(scopedKey);
      } else if (statusCode >= 500) {
        // NEVER delete lock on 5xx: outcome may be committed in SQL or partial -> UNKNOWN
        processedRequests.set(scopedKey, {
          state: "UNKNOWN",
          ownerToken,
          actorScope,
          payloadHash,
          timestamp: Date.now(),
        });
      } else {
        const resolvedTs = Date.now();
        processedRequests.set(scopedKey, {
          state: "COMMITTED",
          ownerToken,
          actorScope,
          payloadHash,
          timestamp: resolvedTs,
          response: {
            status: statusCode,
            headers: res.getHeaders(),
            body,
          },
        });

        setTimeout(() => {
          const latest = processedRequests.get(scopedKey);
          if (latest && latest.ownerToken === ownerToken && latest.timestamp === resolvedTs) {
            processedRequests.delete(scopedKey);
          }
        }, RESOLVED_TTL_MS);
      }
    }

    return originalSend.apply(res, arguments);
  };

  // If handler exited without calling res.send (e.g. res.end() / abnormal abort),
  // NEVER delete the lock; transition IN_PROGRESS -> UNKNOWN so duplicates are blocked.
  res.on("finish", () => {
    if (!captured) {
      const cur = processedRequests.get(scopedKey);
      if (cur && cur.ownerToken === ownerToken && cur.state === "IN_PROGRESS") {
        processedRequests.set(scopedKey, {
          state: "UNKNOWN",
          ownerToken,
          actorScope,
          payloadHash,
          timestamp: Date.now(),
        });
      }
    }
  });

  next();
};
