const path = require("path");

// Owner-approved demo/staging database reuse (all other DBs and UNIPRO strictly blocked)
const APPROVED_STAGING_DBS = new Set(["UCSPONDY"]);

function parseCsvList(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getAppEnv(env = process.env) {
  return String(env?.APP_ENV || "").trim().toLowerCase();
}

function assertExplicitStagingEnv(env = process.env) {
  const appEnv = getAppEnv(env);
  if (!appEnv) {
    return "production";
  }
  return appEnv;
}

function validateStagingEnv(env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  if (appEnv !== "staging") {
    return {
      appEnv,
      dbServer: String(env.DB_SERVER || "").trim(),
      dbPort: Number(env.DB_PORT || 1433),
      dbName: String(env.DB_NAME || "").trim(),
      defaultCompanyCode: String(env.DEFAULT_COMPANY_CODE || "").trim(),
      allowedServers: new Set(parseCsvList(env.ALLOWED_DB_SERVERS).map((s) => s.toLowerCase())),
      allowedDbs: new Set(parseCsvList(env.ALLOWED_DB_NAMES).map((d) => d.toUpperCase())),
    };
  }

  const requiredKeys = [
    "DB_SERVER",
    "DB_PORT",
    "DB_USER",
    "DB_PASSWORD",
    "DB_NAME",
    "ALLOWED_DB_SERVERS",
    "ALLOWED_DB_NAMES",
    "DEFAULT_COMPANY_CODE",
    "JWT_SECRET",
  ];

  const missing = requiredKeys.filter(
    (key) => !env[key] || String(env[key]).trim() === ""
  );
  if (missing.length > 0) {
    throw new Error(
      `FATAL [StagingGuard]: Missing required staging environment variable(s): ${missing.join(", ")}`
    );
  }

  const parsedPort = Number(env.DB_PORT);
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
    throw new Error(
      `FATAL [StagingGuard]: DB_PORT must be a valid TCP port (received: ${JSON.stringify(env.DB_PORT)})`
    );
  }

  const allowedServers = new Set(
    parseCsvList(env.ALLOWED_DB_SERVERS).map((s) => s.toLowerCase())
  );
  const allowedDbs = new Set(
    parseCsvList(env.ALLOWED_DB_NAMES).map((d) => d.toUpperCase())
  );

  if (allowedServers.size === 0) {
    throw new Error("FATAL [StagingGuard]: ALLOWED_DB_SERVERS cannot be empty.");
  }
  if (allowedDbs.size === 0) {
    throw new Error("FATAL [StagingGuard]: ALLOWED_DB_NAMES cannot be empty.");
  }
  if (allowedDbs.has("UNIPRO")) {
    throw new Error(
      'FATAL [StagingGuard]: "UNIPRO" catalog DB is forbidden in staging allowlist.'
    );
  }
  for (const db of allowedDbs) {
    if (!APPROVED_STAGING_DBS.has(db)) {
      throw new Error(
        `FATAL [StagingGuard]: Database "${db}" is not in owner-approved staging DB set (UCSPONDY only).`
      );
    }
  }

  const targetServer = String(env.DB_SERVER).trim().toLowerCase();
  const targetDb = String(env.DB_NAME).trim().toUpperCase();

  if (!allowedServers.has(targetServer)) {
    throw new Error(
      `FATAL [StagingGuard]: DB_SERVER "${env.DB_SERVER}" is not in ALLOWED_DB_SERVERS.`
    );
  }
  if (!APPROVED_STAGING_DBS.has(targetDb) || !allowedDbs.has(targetDb)) {
    throw new Error(
      `FATAL [StagingGuard]: DB_NAME "${env.DB_NAME}" is not permitted (UCSPONDY only in staging).`
    );
  }

  return {
    appEnv: "staging",
    dbServer: String(env.DB_SERVER).trim(),
    dbPort: parsedPort,
    dbName: String(env.DB_NAME).trim(),
    defaultCompanyCode: String(env.DEFAULT_COMPANY_CODE).trim(),
    allowedServers,
    allowedDbs,
  };
}

function assertAllowedDatabaseTarget(serverName, databaseName, env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  if (appEnv !== "staging") {
    return true;
  }
  const validated = validateStagingEnv(env);

  const cleanServer = String(serverName || "").trim().toLowerCase();
  const cleanDb = String(databaseName || "").trim().toUpperCase();

  if (!cleanServer || !validated.allowedServers.has(cleanServer)) {
    throw new Error(
      `FATAL [StagingGuard]: Blocked connection to unallowlisted DB_SERVER "${serverName || "<empty>"}".`
    );
  }
  if (
    !cleanDb ||
    cleanDb === "UNIPRO" ||
    !APPROVED_STAGING_DBS.has(cleanDb) ||
    !validated.allowedDbs.has(cleanDb)
  ) {
    throw new Error(
      `FATAL [StagingGuard]: Blocked connection to unallowlisted database "${databaseName || "<empty>"}".`
    );
  }

  return true;
}

function isRuntimeDdlAllowed(env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  return appEnv !== "staging";
}

function isBackgroundWorkersEnabled(env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  if (appEnv !== "staging") {
    return String(env.ENABLE_BACKGROUND_WORKERS || "").trim().toLowerCase() !== "false";
  }
  return String(env.ENABLE_BACKGROUND_WORKERS || "").trim().toLowerCase() === "true";
}

function getPaymentGatewayMode(env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  const mode = String(env.PAYMENT_GATEWAY_MODE || (appEnv === "staging" ? "mock" : "live")).trim().toLowerCase();
  return mode === "mock" ? "mock" : "live";
}

function getMailMode(env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  const mode = String(env.MAIL_MODE || (appEnv === "staging" ? "sink" : "live")).trim().toLowerCase();
  return mode === "sink" ? "sink" : "live";
}

function getPrinterMode(env = process.env) {
  const appEnv = assertExplicitStagingEnv(env);
  const mode = String(env.PRINTER_MODE || (appEnv === "staging" ? "sink" : "live")).trim().toLowerCase();
  return mode === "sink" ? "sink" : "live";
}

function assertDestructiveScriptAllowed(scriptName, env = process.env) {
  assertExplicitStagingEnv(env);
  const label = scriptName ? path.basename(String(scriptName)) : "destructive script";
  throw new Error(
    `FATAL [StagingGuard]: Destructive script "${label}" is disabled in staging Batch A.`
  );
}

function getStagingTenantMap(env = process.env) {
  const validated = validateStagingEnv(env);

  if (env.STAGING_TENANT_MAP && String(env.STAGING_TENANT_MAP).trim() !== "") {
    let parsed;
    try {
      parsed = JSON.parse(env.STAGING_TENANT_MAP);
    } catch (err) {
      throw new Error(
        `FATAL [StagingGuard]: STAGING_TENANT_MAP is invalid JSON: ${err.message}`
      );
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(
        "FATAL [StagingGuard]: STAGING_TENANT_MAP must be a non-empty JSON array."
      );
    }
    return parsed.map((entry) => {
      const branchCode = String(entry?.branchCode || "").trim();
      const databaseName = String(entry?.databaseName || "").trim();
      if (!branchCode || !databaseName) {
        throw new Error(
          "FATAL [StagingGuard]: Each STAGING_TENANT_MAP entry requires branchCode and databaseName."
        );
      }
      assertAllowedDatabaseTarget(validated.dbServer, databaseName, env);
      return { branchCode, databaseName };
    });
  }

  return [
    {
      branchCode: validated.defaultCompanyCode,
      databaseName: validated.dbName,
    },
  ];
}

module.exports = {
  getAppEnv,
  assertExplicitStagingEnv,
  validateStagingEnv,
  assertAllowedDatabaseTarget,
  isRuntimeDdlAllowed,
  isBackgroundWorkersEnabled,
  getPaymentGatewayMode,
  getMailMode,
  getPrinterMode,
  assertDestructiveScriptAllowed,
  getStagingTenantMap,
};
