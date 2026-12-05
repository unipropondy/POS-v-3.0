const sql = require("mssql");

const SESSION_TIMEOUT_SECONDS = 300;
const VERIFY_CACHE_TTL_MS = 60000; // 60s RAM cache; instant revokes still arrive in <50ms via Socket.IO
const REVOKED_TTL_MS = 24 * 60 * 60 * 1000;
const GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Map key: `${dbKey}:${sessionId}` -> { checkedAt: number }
const activeSessionCache = new Map();
// Map key: `${dbKey}:${sessionId}` -> revokedAt timestamp
const revokedSessionMap = new Map();

function normalizeDbKey(dbName) {
  return String(dbName || "DEFAULT").trim().toUpperCase();
}

function makeKey(dbName, sessionId) {
  return `${normalizeDbKey(dbName)}:${String(sessionId || "").trim()}`;
}

function isValidGuid(val) {
  return typeof val === "string" && GUID_REGEX.test(val.trim());
}

/**
 * Parse dbo.UserMaster.AllowedLogins:
 * - NULL / undefined / "" -> Unlimited (no surprise lockouts on existing stores)
 * - 0 or >= 999           -> Unlimited
 * - 1..998                -> Restricted to N concurrent devices
 */
function parseAllowedLogins(rawVal) {
  if (rawVal === null || rawVal === undefined || String(rawVal).trim() === "") {
    return { isUnlimited: true, limit: 0 };
  }
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num <= 0 || num >= 999) {
    return { isUnlimited: true, limit: 0 };
  }
  return { isUnlimited: false, limit: Math.floor(num) };
}

function markSessionValid(dbName, sessionId) {
  if (!sessionId) return;
  const key = makeKey(dbName, sessionId);
  revokedSessionMap.delete(key);
  activeSessionCache.set(key, { checkedAt: Date.now() });
}

function markSessionRevoked(dbName, sessionId) {
  if (!sessionId) return;
  const key = makeKey(dbName, sessionId);
  activeSessionCache.delete(key);
  revokedSessionMap.set(key, Date.now());

  if (revokedSessionMap.size > 500) {
    const cutoff = Date.now() - REVOKED_TTL_MS;
    for (const [k, ts] of revokedSessionMap.entries()) {
      if (ts < cutoff) revokedSessionMap.delete(k);
    }
  }
}

function isLocallyRevoked(dbName, sessionId) {
  if (!sessionId) return false;
  const key = makeKey(dbName, sessionId);
  const ts = revokedSessionMap.get(key);
  if (!ts) return false;
  if (Date.now() - ts > REVOKED_TTL_MS) {
    revokedSessionMap.delete(key);
    return false;
  }
  return true;
}

function emitSessionRevoked(io, sessionId, message) {
  if (!io || !sessionId) return;
  const cleanId = String(sessionId).trim();
  io.to(`session_${cleanId}`).emit("session_revoked", {
    sessionId: cleanId,
    message: message || "Your account was signed in on another device.",
    timestamp: new Date().toISOString(),
  });
}

/**
 * Single-query SARGable session check with 60s RAM cache.
 * Combines UserMaster.AllowedLogins + UserSessions lookup into 1 SQL round-trip on cache miss.
 */
async function verifyActiveSession(pool, dbName, sessionId, userId) {
  if (!sessionId || !userId) return true;
  if (isLocallyRevoked(dbName, sessionId)) return false;

  const key = makeKey(dbName, sessionId);
  const cached = activeSessionCache.get(key);
  if (cached && Date.now() - cached.checkedAt < VERIFY_CACHE_TTL_MS) {
    return true;
  }

  if (!pool || !pool.connected) return true;

  try {
    const cleanUserId = String(userId).trim();
    const cleanSessionId = String(sessionId).trim();
    const request = pool
      .request()
      .input("SessionId", sql.VarChar(100), cleanSessionId)
      .input("UserIdStr", sql.VarChar(100), cleanUserId);

    const userWhere = isValidGuid(cleanUserId)
      ? (() => {
          request.input("UserGuid", sql.UniqueIdentifier, cleanUserId);
          return "u.UserId = @UserGuid";
        })()
      : "CAST(u.UserId AS VARCHAR(100)) = @UserIdStr";

    const res = await request.query(`
      SELECT TOP 1
        u.AllowedLogins,
        s.SessionId,
        DATEDIFF(SECOND, s.LastHeartbeat, GETDATE()) AS AgeSec
      FROM [dbo].[UserMaster] u WITH (NOLOCK)
      LEFT JOIN [dbo].[UserSessions] s WITH (NOLOCK)
        ON s.SessionId = @SessionId AND s.UserId = @UserIdStr
      WHERE ${userWhere}
    `);

    const row = res.recordset[0];
    if (!row) return true;

    if (row.SessionId) {
      markSessionValid(dbName, cleanSessionId);
      if ((row.AgeSec || 0) > 30) {
        pool
          .request()
          .input("SessionId", sql.VarChar(100), cleanSessionId)
          .query(`UPDATE [dbo].[UserSessions] SET LastHeartbeat = GETDATE() WHERE SessionId = @SessionId`)
          .catch(() => {});
      }
      return true;
    }

    const { isUnlimited } = parseAllowedLogins(row.AllowedLogins);
    if (isUnlimited) {
      markSessionValid(dbName, cleanSessionId);
      return true;
    }

    markSessionRevoked(dbName, cleanSessionId);
    return false;
  } catch (err) {
    console.warn("[SessionManager] verifyActiveSession warning:", err.message);
    return true;
  }
}

/**
 * Non-blocking audit log for device logins, takeovers, and admin unlocks.
 */
function logAuthAudit(pool, event) {
  if (!pool || !pool.connected || !event) return;
  pool
    .request()
    .input("EventType", sql.VarChar(30), String(event.eventType || "INFO").slice(0, 30))
    .input("UserId", sql.VarChar(100), String(event.userId || "").slice(0, 100))
    .input("UserName", sql.NVarChar(100), event.userName ? String(event.userName).slice(0, 100) : null)
    .input("SessionId", sql.VarChar(100), event.sessionId ? String(event.sessionId).slice(0, 100) : null)
    .input("DeviceId", sql.VarChar(120), event.deviceId ? String(event.deviceId).slice(0, 120) : null)
    .input("DeviceName", sql.NVarChar(150), event.deviceName ? String(event.deviceName).slice(0, 150) : null)
    .input("TargetSessionId", sql.VarChar(100), event.targetSessionId ? String(event.targetSessionId).slice(0, 100) : null)
    .input("TargetDeviceName", sql.NVarChar(150), event.targetDeviceName ? String(event.targetDeviceName).slice(0, 150) : null)
    .input("IpAddress", sql.VarChar(100), event.ipAddress ? String(event.ipAddress).slice(0, 100) : null)
    .input("Details", sql.NVarChar(400), event.details ? String(event.details).slice(0, 400) : null)
    .query(`
      INSERT INTO [dbo].[AuthSessionAudit] (
        EventType, UserId, UserName, SessionId, DeviceId, DeviceName,
        TargetSessionId, TargetDeviceName, IpAddress, Details
      )
      VALUES (
        @EventType, @UserId, @UserName, @SessionId, @DeviceId, @DeviceName,
        @TargetSessionId, @TargetDeviceName, @IpAddress, @Details
      )
    `)
    .catch((err) => {
      console.warn("[SessionManager] logAuthAudit warning:", err.message);
    });
}

/**
 * Purges sessions inactive for > 24 hours so UserSessions stays small.
 */
async function cleanupStaleSessions(pool) {
  if (!pool || !pool.connected) return 0;
  try {
    const res = await pool.request().query(`
      IF OBJECT_ID('[dbo].[UserSessions]', 'U') IS NOT NULL
      BEGIN
        DELETE FROM [dbo].[UserSessions]
        WHERE LastHeartbeat < DATEADD(HOUR, -24, GETDATE());
        SELECT @@ROWCOUNT AS deletedCount;
      END
      ELSE
        SELECT 0 AS deletedCount;
    `);
    return res.recordset[0]?.deletedCount || 0;
  } catch (err) {
    console.warn("[SessionManager] cleanupStaleSessions warning:", err.message);
    return 0;
  }
}

module.exports = {
  SESSION_TIMEOUT_SECONDS,
  isValidGuid,
  parseAllowedLogins,
  markSessionValid,
  markSessionRevoked,
  isLocallyRevoked,
  emitSessionRevoked,
  verifyActiveSession,
  logAuthAudit,
  cleanupStaleSessions,
};
