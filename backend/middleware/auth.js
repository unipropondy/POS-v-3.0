const jwt = require("jsonwebtoken");
const { getPoolForDatabase } = require("../config/db");
const { verifyActiveSession } = require("../utils/sessionManager");

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error("FATAL: JWT_SECRET environment variable is not set!");
}

const authenticateToken = async (req, res, next) => {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({ error: "Access token is required" });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const dbName = decoded.databaseName || req.databaseName || null;
    if (
      decoded.databaseName &&
      req.databaseName &&
      String(decoded.databaseName).trim().toUpperCase() !== String(req.databaseName).trim().toUpperCase()
    ) {
      return res.status(403).json({
        success: false,
        error: "Tenant mismatch",
        message: "Token tenant does not match request tenant context.",
      });
    }
    const finalUserId = decoded.userId || decoded.id;

    // Enforce single/multi-device session validity for staff logins that carry a sessionId
    if (decoded.sessionId && decoded.role !== "MEMBER") {
      let pool = req.pool || req.db || null;
      if (!pool && dbName) {
        pool = await getPoolForDatabase(dbName).catch(() => null);
      }
      const isActive = await verifyActiveSession(pool, dbName, decoded.sessionId, finalUserId);
      if (!isActive) {
        return res.status(401).json({
          success: false,
          sessionRevoked: true,
          error: "Session ended or signed in on another device.",
          message: "Your account was signed in on another device.",
        });
      }
    }

    // Populate req.user with fallback compatibility fields
    req.user = {
      ...decoded,
      id: finalUserId,
      username: decoded.userName || decoded.username || "Admin",
      userName: decoded.userName || decoded.username || "Admin",
      companyCode: decoded.companyCode || req.companyCode || null,
      databaseName: dbName,
    };
    return next();
  } catch (err) {
    return res.status(403).json({ error: "Invalid or expired token" });
  }
};

module.exports = { authenticateToken };
