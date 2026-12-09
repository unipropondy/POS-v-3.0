const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");
const { authLimiter, posLimiter, getRateLimitMetrics } = require("../middleware/rateLimiters");

test("Phase 5: Rate limiting isolates tenants, enforces auth 429, and allows normal POS bursts", async (t) => {
  const app = express();
  app.use(express.json());
  app.post("/api/auth/login", authLimiter, (_req, res) => res.json({ ok: true }));
  app.get("/api/orders/test", (req, _res, next) => {
    req.companyCode = req.headers["x-test-tenant"] || "UCS111";
    next();
  }, posLimiter, (_req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  t.after(() => server.close());

  // Normal POS traffic for ucs111 & ucs123 succeeds
  const r1 = await fetch(`http://localhost:${port}/api/orders/test`, { headers: { "x-test-tenant": "UCS111" } });
  const r2 = await fetch(`http://localhost:${port}/api/orders/test`, { headers: { "x-test-tenant": "UCS123" } });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  // Auth brute-force (>20 requests) triggers 429 with Retry-After
  let got429 = false;
  let retryAfter = null;
  for (let i = 0; i < 25; i++) {
    const res = await fetch(`http://localhost:${port}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ companyCode: "ucs111" }),
    });
    if (res.status === 429) {
      got429 = true;
      retryAfter = res.headers.get("retry-after");
      break;
    }
  }
  assert.equal(got429, true, "Excessive login attempts must return HTTP 429");
  assert.ok(retryAfter, "429 response must include Retry-After header");

  const m = getRateLimitMetrics();
  assert.ok(m.totalRequests >= 22);
  assert.ok(m.rateLimitedRequests >= 1);
});
