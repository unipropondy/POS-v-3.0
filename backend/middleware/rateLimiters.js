const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = rateLimit;

const metrics = {
  totalRequests: 0,
  rateLimitedRequests: 0,
  byCategory: {},
  byTenant: {},
};

function recordMetric(category, tenant, limited = false) {
  metrics.totalRequests += 1;
  if (limited) metrics.rateLimitedRequests += 1;
  metrics.byCategory[category] = (metrics.byCategory[category] || 0) + 1;
  const t = String(tenant || "UNKNOWN").toUpperCase();
  metrics.byTenant[t] = (metrics.byTenant[t] || 0) + 1;
}

function getTenantKey(req) {
  // Prefer verified JWT tenant (set by tenancyMiddleware), never trust arbitrary client headers alone for auth quota
  const tenant = req.companyCode || req.databaseName || "PUBLIC";
  const actor = req.user?.userId || req.user?.id || req.storeId || ipKeyGenerator(req.ip || "0.0.0.0");
  return `${String(tenant).toUpperCase()}::${String(actor)}`;
}

function createLimiter({ category, windowMs, max, keyGenerator }) {
  const mode = String(process.env.RATE_LIMIT_MODE || "enforce").trim().toLowerCase();
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: keyGenerator || getTenantKey,
    handler: (req, res, _next, options) => {
      const tenant = req.companyCode || "PUBLIC";
      recordMetric(category, tenant, true);
      if (mode === "monitor") {
        console.warn(`📊 [RateLimit:Monitor] Would limit ${category} for ${tenant}`);
        return _next();
      }
      res.setHeader("Retry-After", String(Math.ceil(options.windowMs / 1000)));
      return res.status(options.statusCode || 429).json({
        success: false,
        error: "Too many requests, please try again shortly.",
        category,
      });
    },
    skip: (req) => {
      recordMetric(category, req.companyCode || "PUBLIC", false);
      return false;
    },
  });
}

const authLimiter = createLimiter({
  category: "auth",
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_AUTH_MAX || "20", 10) || 20,
  keyGenerator: (req) => `auth::${ipKeyGenerator(req.ip || "0.0.0.0")}`,
});

const posLimiter = createLimiter({
  category: "pos",
  windowMs: 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_POS_MAX || "600", 10) || 600,
});

const publicQrLimiter = createLimiter({
  category: "public_qr",
  windowMs: 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_QR_MAX || "120", 10) || 120,
});

const reportLimiter = createLimiter({
  category: "reports",
  windowMs: 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_REPORT_MAX || "30", 10) || 30,
});

function getRateLimitMetrics() {
  const mem = process.memoryUsage();
  return {
    ...metrics,
    memoryRssMb: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
  };
}

module.exports = {
  authLimiter,
  posLimiter,
  publicQrLimiter,
  reportLimiter,
  getRateLimitMetrics,
};
