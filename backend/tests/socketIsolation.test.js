const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { io: Client } = require("socket.io-client");

test("Phase 3: Socket.IO JWT auth, rejection, and ucs111 vs ucs123 room isolation", async (t) => {
  const SECRET = "test-socket-secret";
  const httpServer = http.createServer();
  const io = new Server(httpServer, { cors: { origin: "*" } });

  io.use((socket, next) => {
    const rawToken = socket.handshake.auth?.token;
    if (rawToken) {
      try {
        const decoded = jwt.verify(rawToken, SECRET);
        const companyCode = String(decoded.companyCode || "").trim().toUpperCase();
        if (!companyCode) return next(new Error("Unauthorized: Missing tenant"));
        socket.data.tenant = { companyCode, isPublic: false };
        return next();
      } catch (_e) {
        return next(new Error("Unauthorized: Invalid or expired token"));
      }
    }
    const publicCompany = String(socket.handshake.auth?.companyCode || "").trim().toUpperCase();
    if (publicCompany) {
      socket.data.tenant = {
        companyCode: publicCompany,
        isPublic: true,
        tableId: socket.handshake.auth?.tableId || null,
      };
      return next();
    }
    return next(new Error("Unauthorized: Missing authentication"));
  });

  io.on("connection", (socket) => {
    const tenant = socket.data.tenant;
    if (tenant && !tenant.isPublic) {
      socket.join(`company:${tenant.companyCode}`);
    } else if (tenant?.isPublic && tenant.tableId) {
      socket.join(`company:${tenant.companyCode}:table:${tenant.tableId}`);
    }
    socket.on("new_order", (data) => {
      if (!tenant || tenant.isPublic) return;
      io.to(`company:${tenant.companyCode}`).emit("new_order", data);
    });
  });

  await new Promise((resolve) => httpServer.listen(0, resolve));
  const port = httpServer.address().port;
  const url = `http://localhost:${port}`;

  t.after(async () => {
    io.close();
    httpServer.close();
  });

  // 1. Reject missing auth
  await assert.rejects(
    () => new Promise((resolve, reject) => {
      const c = Client(url, { transports: ["websocket"], reconnection: false });
      c.on("connect", () => { c.disconnect(); resolve(); });
      c.on("connect_error", (err) => { c.disconnect(); reject(err); });
    }),
    /Unauthorized/
  );

  // 2. Reject expired JWT
  const expiredToken = jwt.sign({ companyCode: "ucs111", userId: 1 }, SECRET, { expiresIn: -10 });
  await assert.rejects(
    () => new Promise((resolve, reject) => {
      const c = Client(url, { auth: { token: expiredToken }, transports: ["websocket"], reconnection: false });
      c.on("connect", () => { c.disconnect(); resolve(); });
      c.on("connect_error", (err) => { c.disconnect(); reject(err); });
    }),
    /Unauthorized/
  );

  // 3. ucs111 vs ucs123 isolation
  const tok111 = jwt.sign({ companyCode: "ucs111", userId: 1 }, SECRET, { expiresIn: "1h" });
  const tok123 = jwt.sign({ companyCode: "ucs123", userId: 2 }, SECRET, { expiresIn: "1h" });

  const c111 = Client(url, { auth: { token: tok111 }, transports: ["websocket"], reconnection: false });
  const c123 = Client(url, { auth: { token: tok123 }, transports: ["websocket"], reconnection: false });
  const cPub = Client(url, { auth: { companyCode: "ucs111", tableId: "table-12" }, transports: ["websocket"], reconnection: false });

  await Promise.all([
    new Promise((r) => c111.on("connect", r)),
    new Promise((r) => c123.on("connect", r)),
    new Promise((r) => cPub.on("connect", r)),
  ]);

  let received111 = 0;
  let received123 = 0;
  let receivedPub = 0;
  c111.on("new_order", () => { received111 += 1; });
  c123.on("new_order", () => { received123 += 1; });
  cPub.on("new_order", () => { receivedPub += 1; });

  c111.emit("new_order", { orderId: "ORD-1" });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(received111, 1, "ucs111 receives its own event");
  assert.equal(received123, 0, "ucs123 must NOT receive ucs111 event");
  assert.equal(receivedPub, 0, "public QR must NOT receive staff-only event");

  c111.disconnect();
  c123.disconnect();
  cPub.disconnect();
});
