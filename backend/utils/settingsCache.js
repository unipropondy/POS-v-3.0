const sql = require("mssql");
const { poolPromise, tenancyContext } = require("../config/db");

const holdOvertimeCache = new Map(); // dbKey -> { value, time }
const companySettingsCache = new Map(); // dbKey -> { value, time }
const appSettingsCache = new Map(); // dbKey -> { value, time }
const paymodesCache = new Map(); // `${dbKey}:${variant}` -> { value, time }
const printMasterCache = new Map(); // dbKey -> { value, time }
const DEFAULT_CACHE_TTL_MS = 60000; // 60 seconds cache TTL

function getCacheTtlMs(overrideMaxAgeMs) {
  if (typeof overrideMaxAgeMs === "number" && overrideMaxAgeMs >= 0) {
    return overrideMaxAgeMs;
  }
  const envTtl = Number(process.env.SETTINGS_CACHE_TTL_MS);
  return Number.isFinite(envTtl) && envTtl >= 0 ? envTtl : DEFAULT_CACHE_TTL_MS;
}

function isCacheFresh(entry, now, maxAgeMs) {
  if (!entry) return false;
  const ttl = getCacheTtlMs(maxAgeMs);
  return ttl > 0 && (now - entry.time < ttl);
}

function getTenantDbKey(overrideDb) {
  if (overrideDb) return String(overrideDb).trim().toUpperCase();
  const store = tenancyContext.getStore();
  return (store?.databaseName || "DEFAULT").toUpperCase();
}

async function getHoldOvertimeMinutes(targetDb, options = {}) {
  const dbKey = getTenantDbKey(targetDb);
  const now = Date.now();
  const cached = holdOvertimeCache.get(dbKey);
  if (!options.bypassCache && isCacheFresh(cached, now, options.maxAgeMs)) {
    console.log(`⚡ [SettingsCache] Cache HIT (${dbKey}): HoldOvertimeMinutes`);
    return cached.value;
  }

  console.log(`⚡ [SettingsCache] Cache MISS (${dbKey}): HoldOvertimeMinutes`);
  let holdMinutes = 30;
  try {
    const pool = await poolPromise;
    if (pool && pool.connected !== false) {
      const result = await pool.request().query("SELECT TOP 1 HoldOvertimeMinutes FROM CompanySettings WITH (NOLOCK)");
      if (result.recordset.length > 0) {
        holdMinutes = result.recordset[0].HoldOvertimeMinutes || 30;
      }
      holdOvertimeCache.set(dbKey, { value: holdMinutes, time: now });
    }
  } catch (err) {
    console.error(`⚠️ [SettingsCache] Error fetching HoldOvertimeMinutes for ${dbKey}:`, err.message);
    if (cached) return cached.value;
    return 30;
  }

  return holdMinutes;
}

async function getCompanySettings(targetDb, options = {}) {
  const dbKey = getTenantDbKey(targetDb);
  const now = Date.now();
  const cached = companySettingsCache.get(dbKey);
  if (!options.bypassCache && isCacheFresh(cached, now, options.maxAgeMs)) {
    console.log(`⚡ [SettingsCache] Cache HIT (${dbKey}): CompanySettings`);
    return cached.value;
  }

  console.log(`⚡ [SettingsCache] Cache MISS (${dbKey}): CompanySettings`);
  let settings = null;
  try {
    const pool = await poolPromise;
    if (pool && pool.connected !== false) {
      // 1. Try to get specific Master Settings (ID 1)
      let result = await pool.request()
        .query("SELECT * FROM CompanySettings WHERE Id = '1'");
      
      // 2. Fallback: If not found OR if the found record has NO NAME (empty shell)
      if (result.recordset.length === 0 || !result.recordset[0].CompanyName || result.recordset[0].CompanyName.trim() === '') {
        const fallbackResult = await pool.request()
          .query("SELECT TOP 1 * FROM CompanySettings WHERE CompanyName IS NOT NULL AND CompanyName <> '' ORDER BY UpdatedOn DESC");
        
        if (fallbackResult.recordset.length > 0) {
          result = fallbackResult;
        }
      }

      if (result.recordset.length > 0) {
        settings = result.recordset[0];
        companySettingsCache.set(dbKey, { value: settings, time: now });
      }
    }
  } catch (err) {
    console.error(`⚠️ [SettingsCache] Error fetching CompanySettings for ${dbKey}:`, err.message);
    if (cached) return cached.value;
  }

  return settings;
}

async function getAppSettings(targetDb, options = {}) {
  const dbKey = getTenantDbKey(targetDb);
  const now = Date.now();
  const cached = appSettingsCache.get(dbKey);
  if (!options.bypassCache && isCacheFresh(cached, now, options.maxAgeMs)) {
    console.log(`⚡ [SettingsCache] Cache HIT (${dbKey}): AppSettings`);
    return cached.value;
  }

  console.log(`⚡ [SettingsCache] Cache MISS (${dbKey}): AppSettings`);
  let settings = {};
  try {
    const pool = await poolPromise;
    if (pool && pool.connected !== false) {
      const result = await pool.request().query("SELECT TOP 1 * FROM AppSettings");
      if (result.recordset.length > 0) {
        settings = result.recordset[0];
      }
      appSettingsCache.set(dbKey, { value: settings, time: now });
    }
  } catch (err) {
    console.error(`⚠️ [SettingsCache] Error fetching AppSettings for ${dbKey}:`, err.message);
    if (cached) return cached.value;
  }

  return settings;
}

/**
 * Tenant-scoped active Paymode lookup.
 * When `options.transaction` or `options.bypassCache` is provided (e.g. authoritative checkout validation),
 * reads directly from SQL without serving cached rows.
 */
async function getActivePaymodes(targetDb, options = {}) {
  const dbKey = getTenantDbKey(targetDb);
  const cacheKey = `${dbKey}:ACTIVE`;
  const now = Date.now();
  const cached = paymodesCache.get(cacheKey);
  const forceFresh = Boolean(options.bypassCache || options.transaction);

  if (!forceFresh && isCacheFresh(cached, now, options.maxAgeMs)) {
    return cached.value;
  }

  const executor = options.transaction || (await poolPromise);
  if (!executor || (!options.transaction && executor.connected === false)) {
    return cached ? cached.value : [];
  }

  const result = await executor
    .request()
    .query("SELECT Position, PayMode, Description, Active FROM [dbo].[Paymode] WHERE Active = 1 ORDER BY Position ASC");
  const rows = result.recordset || [];
  if (!options.transaction) {
    paymodesCache.set(cacheKey, { value: rows, time: now });
  }
  return rows;
}

/**
 * Tenant-scoped Paymode catalog for GET /api/sales/payment-methods.
 */
async function getPaymodeCatalog(targetDb, options = {}) {
  const isKiosk = Boolean(options.isKiosk);
  const dbKey = getTenantDbKey(targetDb);
  const cacheKey = `${dbKey}:${isKiosk ? "KIOSK" : "ALL"}`;
  const now = Date.now();
  const cached = paymodesCache.get(cacheKey);

  if (!options.bypassCache && isCacheFresh(cached, now, options.maxAgeMs)) {
    return cached.value;
  }

  const pool = await poolPromise;
  if (!pool || pool.connected === false) {
    return cached ? cached.value : [];
  }

  const colCheck = await pool.request().query(`
    SELECT
      COL_LENGTH('dbo.Paymode', 'Kiosk_Active') AS hasKioskActive,
      COL_LENGTH('dbo.Paymode', 'Image') AS hasImage,
      COL_LENGTH('dbo.Paymode', 'PaymodeImage') AS hasPaymodeImage
  `);
  const hasKioskActive = !!colCheck.recordset?.[0]?.hasKioskActive;
  const hasImage = !!colCheck.recordset?.[0]?.hasImage;
  const hasPaymodeImage = !!colCheck.recordset?.[0]?.hasPaymodeImage;

  const kioskSelect = hasKioskActive
    ? "ISNULL(Kiosk_Active, 0) as kioskActive"
    : "ISNULL(Active, 1) as kioskActive";
  const imageSelect =
    hasImage && hasPaymodeImage
      ? "COALESCE(NULLIF(LTRIM(RTRIM(CAST(Image AS NVARCHAR(MAX)))), ''), NULLIF(LTRIM(RTRIM(CAST(PaymodeImage AS NVARCHAR(MAX)))), '')) as image"
      : hasImage
        ? "Image as image"
        : hasPaymodeImage
          ? "PaymodeImage as image"
          : "NULL as image";
  const whereClause =
    isKiosk && hasKioskActive ? "WHERE ISNULL(Kiosk_Active, 0) = 1" : "";

  const result = await pool.request().query(`
      SELECT 
        RTRIM(LTRIM(PayMode))       as payMode,
        RTRIM(LTRIM(Description))   as description,
        Position,
        Active        as active,
        ${kioskSelect},
        ${imageSelect},
        DeviceSN,
        DeviceSalt,
        YeahPayEnabled,
        ISNULL(Commission, 0)      as commission,
        ISNULL(ServiceCharge, 0)   as serviceCharge,
        ISNULL(IsEntertainment, 0) as isEntertainment,
        ISNULL(IsVoucher, 0)       as isVoucher
      FROM [dbo].[Paymode] 
      ${whereClause}
      ORDER BY Position ASC
    `);
  const rows = (result.recordset || []).map((r) => {
    let image = r.image;
    if (Buffer.isBuffer(image)) {
      image = `data:image/png;base64,${image.toString("base64")}`;
    } else if (typeof image === "string") {
      const trimmed = image.trim();
      if (
        trimmed &&
        !trimmed.startsWith("data:") &&
        !trimmed.startsWith("http://") &&
        !trimmed.startsWith("https://") &&
        !trimmed.startsWith("/") &&
        (trimmed.startsWith("iVBOR") ||
          trimmed.startsWith("/9j/") ||
          trimmed.startsWith("R0lGOD") ||
          trimmed.startsWith("UklGR") ||
          trimmed.length > 100)
      ) {
        const mime = trimmed.startsWith("/9j/") ? "image/jpeg" : "image/png";
        image = `data:${mime};base64,${trimmed}`;
      } else {
        image = trimmed || null;
      }
    }
    return {
      ...r,
      image: image || null,
    };
  });

  paymodesCache.set(cacheKey, { value: rows, time: now });
  return rows;
}

/**
 * Tenant-scoped PrintMaster lookup with bounded TTL and live bypass support.
 */
async function getPrintMasterConfig(targetDb, options = {}) {
  const dbKey = getTenantDbKey(targetDb);
  const now = Date.now();
  const cached = printMasterCache.get(dbKey);
  const forceFresh = Boolean(options.bypassCache || options.transaction);

  if (!forceFresh && isCacheFresh(cached, now, options.maxAgeMs)) {
    return cached.value;
  }

  const executor = options.transaction || (await poolPromise);
  if (!executor || (!options.transaction && executor.connected === false)) {
    return cached ? cached.value : [];
  }

  const result = await executor
    .request()
    .query("SELECT * FROM PrintMaster ORDER BY PrinterId ASC");
  const rows = result.recordset || [];
  if (!options.transaction) {
    printMasterCache.set(dbKey, { value: rows, time: now });
  }
  return rows;
}

async function getBusinessTimezoneSettings(targetDb) {
  const companySettings = await getCompanySettings(targetDb);
  
  return {
    timezone: companySettings?.BusinessTimezone || 'Asia/Singapore',
    offsetMinutes: companySettings?.DayEndOffsetMinutes != null ? Number(companySettings.DayEndOffsetMinutes) : 0
  };
}

function invalidateCache(targetDb) {
  if (targetDb) {
    const dbKey = String(targetDb).trim().toUpperCase();
    console.log(`⚡ [SettingsCache] Cache INVALIDATION for ${dbKey}`);
    holdOvertimeCache.delete(dbKey);
    companySettingsCache.delete(dbKey);
    appSettingsCache.delete(dbKey);
    printMasterCache.delete(dbKey);
    for (const k of paymodesCache.keys()) {
      if (k.startsWith(`${dbKey}:`)) {
        paymodesCache.delete(k);
      }
    }
  } else {
    console.log("⚡ [SettingsCache] Cache INVALIDATION: Clearing all settings cache");
    holdOvertimeCache.clear();
    companySettingsCache.clear();
    appSettingsCache.clear();
    printMasterCache.clear();
    paymodesCache.clear();
  }
}

module.exports = {
  getHoldOvertimeMinutes,
  getCompanySettings,
  getAppSettings,
  getActivePaymodes,
  getPaymodeCatalog,
  getPrintMasterConfig,
  getBusinessTimezoneSettings,
  invalidateCache
};
