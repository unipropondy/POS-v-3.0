const assert = require("assert");
const Module = require("module");
process.env.JWT_SECRET = process.env.JWT_SECRET || "unit-test-jwt-secret";

const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

/**
 * Minimal in-memory SQL mock exercising the exact T-SQL queries and parameters in
 * backend/routes/orders.js (`syncToProfessionalTables`, `settlePaidQROrder`,
 * and `/complete-online-payment`).
 */
function createMinimalSqlEnv(initialSettings = {}) {
  const companySettings = {
    GSTPercentage: 10,
    ServiceChargePercentage: 10,
    TWServiceChargePercentage: 0,
    TakeawayCharges: 0,
    ...initialSettings,
  };

  const tables = [
    { TableId: "10000000-0000-0000-0000-000000000004", TableNumber: "T4", DiningSection: 1, Status: 0, CurrentOrderId: null, TotalAmount: 0, Pax: 2, CustomerName: null, entry_status: null },
    { TableId: "40000000-0000-0000-0000-000000000001", TableNumber: "TW1", DiningSection: 4, Status: 0, CurrentOrderId: null, TotalAmount: 0, Pax: 1, CustomerName: null, entry_status: null },
    { TableId: "40000000-0000-0000-0000-000000000003", TableNumber: "TW3", DiningSection: 4, Status: 0, CurrentOrderId: null, TotalAmount: 0, Pax: 1, CustomerName: null, entry_status: null },
  ];

  const orders = [];
  const orderDetails = [];
  const settlementHeaders = [];
  const invoices = [];
  const invoiceCurs = [];
  const settlementTotalSales = [];
  const settlementDetails = [];
  const settlementTranDetails = [];
  const paymentDetails = [];
  const paymentDetailCurs = [];
  const paymentTxDetails = [];
  const idempotencyKeys = new Map();

  const recomputeSqlTotals = (orderId) => {
    const o = orders.find((x) => x.OrderId === orderId);
    if (!o) return;
    const active = orderDetails.filter((d) => d.OrderId === orderId && d.StatusCode !== 0);
    const subTotal = round2(active.reduce((s, d) => s + Number(d.ActualAmount || 0), 0));
    const sc = round2(active.reduce((s, d) => s + Number(d.ServiceCharge || 0), 0));
    const tw = round2(
      active.reduce(
        (s, d) => s + (d.isTakeAway ? Number(d.Quantity || 1) * Number(companySettings.TakeawayCharges || 0) : 0),
        0,
      ),
    );
    const disc = Number(o.DiscountAmount || 0);
    const taxable = Math.max(0, subTotal - disc);
    const gstRate = Number(companySettings.GSTPercentage || 0) / 100;
    const tax = round2((taxable + sc + tw) * gstRate);
    const total = round2(taxable + sc + tw + tax);

    o.TotalLineItemAmount = subTotal;
    o.TotalAmountLessFreight = subTotal;
    o.TakeawayCharge = tw;
    o.ServiceCharge = sc;
    o.TotalTax = tax;
    o.RoundedBy = Number(o.RoundedBy || 0);
    o.TotalAmount = total;
  };

  class MockRequest {
    constructor() {
      this.params = {};
    }
    input(name, _type, val) {
      this.params[name] = val;
      return this;
    }
    async query(sqlText) {
      const q = String(sqlText);

      // Idempotency table (for /complete-online-payment duplicate callback test)
      if (q.includes("FROM [dbo].[ApiIdempotencyKeys]")) {
        const key = `${this.params.TenantDb}|${this.params.Method}|${this.params.RoutePath}|${this.params.IdempotencyKey}`;
        const row = idempotencyKeys.get(key);
        return { recordset: row ? [row] : [] };
      }
      if (q.includes("INSERT INTO [dbo].[ApiIdempotencyKeys]")) {
        const key = `${this.params.TenantDb}|${this.params.Method}|${this.params.RoutePath}|${this.params.IdempotencyKey}`;
        idempotencyKeys.set(key, {
          TenantDb: this.params.TenantDb,
          Method: this.params.Method,
          RoutePath: this.params.RoutePath,
          IdempotencyKey: this.params.IdempotencyKey,
          ActorScope: this.params.ActorScope,
          PayloadHash: this.params.PayloadHash,
          OwnerToken: this.params.OwnerToken,
          State: "IN_PROGRESS",
          StatusCode: null,
          ResponseBody: null,
        });
        return { rowsAffected: [1] };
      }
      if (q.includes("UPDATE [dbo].[ApiIdempotencyKeys]") && q.includes("SET State = 'COMMITTED'")) {
        const key = `${this.params.TenantDb}|${this.params.Method}|${this.params.RoutePath}|${this.params.IdempotencyKey}`;
        const row = idempotencyKeys.get(key);
        if (row) {
          row.State = "COMMITTED";
          row.StatusCode = this.params.StatusCode;
          row.ResponseBody = this.params.ResponseBody;
          return { rowsAffected: [1] };
        }
        return { rowsAffected: [0] };
      }

      if (q.includes("TakeawayCharges") && q.includes("FROM CompanySettings") && q.includes("SELECT TOP 1 ISNULL(TakeawayCharges")) {
        return { recordset: [{ TakeawayCharges: companySettings.TakeawayCharges }] };
      }

      // initRes in syncToProfessionalTables
      if (q.includes("DECLARE @ActualTableId UNIQUEIDENTIFIER") && q.includes("SELECT @ActualTableId as ActualTableId")) {
        const tid = String(this.params.tableId || "").toUpperCase();
        const tbl = tables.find((t) => t.TableId.toUpperCase() === tid || t.TableNumber.toUpperCase() === tid);
        const ordNo = String(this.params.orderNo || "");
        const existingHeader = orders.find(
          (o) => o.OrderNumber === ordNo || (tbl && o.Tableno === tbl.TableNumber && !o.isOrderClosed),
        );
        const sec = tbl ? tbl.DiningSection : 4;
        return {
          recordsets: [
            existingHeader ? [existingHeader] : [],
            [
              {
                ActualTableId: tbl ? tbl.TableId : null,
                ActualTableNo: tbl ? tbl.TableNumber : "TAKEAWAY",
                PriorityCode: sec,
                Pax: tbl ? tbl.Pax : null,
                CustomerName: tbl ? tbl.CustomerName : null,
                TableEntryStatus: tbl ? tbl.entry_status : null,
                DiningSection: sec,
              },
            ],
          ],
          recordset: existingHeader ? [existingHeader] : [],
        };
      }

      if (q.includes("INSERT INTO RestaurantOrderCur")) {
        orders.push({
          OrderId: this.params.orderId,
          OrderNumber: this.params.orderNo,
          Tableno: this.params.tableNo,
          StatusCode: 1,
          isOrderClosed: 0,
          BusinessUnitId: this.params.bizId,
          IsTakeAway: Boolean(this.params.isTakeaway),
          DiscountAmount: Number(this.params.discAmt || 0),
          entry_status: this.params.entryStatus || null,
          TakeawayCharge: Number(this.params.takeawayCharge || 0),
          ServiceCharge: 0,
          TotalTax: 0,
          RoundedBy: 0,
          TotalAmount: 0,
          TotalLineItemAmount: 0,
          TotalAmountLessFreight: 0,
          start_date: this.params.startDate,
        });
        return { rowsAffected: [1] };
      }

      if (q.includes("SELECT OrderId, OrderNumber") && q.includes("OrderId <> @orderGuid")) {
        return { recordset: [] };
      }

      if (q.includes("-- Process Item")) {
        const idxs = Object.keys(this.params)
          .filter((k) => /^id\d+$/.test(k))
          .map((k) => k.slice(2));
        for (const i of idxs) {
          const qty = Number(this.params[`qty${i}`] || 1);
          const price = Number(this.params[`cost${i}`] || 0);
          orderDetails.push({
            OrderDetailId: this.params[`id${i}`],
            OrderId: this.params.orderId,
            DishId: this.params[`dish${i}`],
            DishName: this.params[`name${i}`],
            Description: this.params[`name${i}`],
            Quantity: qty,
            PricePerUnit: price,
            ActualAmount: round2(price * qty),
            TotalDetailLineAmount: round2(price * qty),
            StatusCode: Number(this.params[`status${i}`] ?? 2),
            ModifiersJSON: this.params[`mods${i}`] || null,
            ComboDetailsJSON: this.params[`combo${i}`] || null,
            OrderNumber: this.params.orderNo,
            Remarks: this.params[`note${i}`] || "",
            isTakeAway: Boolean(this.params[`tw${i}`]),
            DiscountAmount: Number(this.params[`disc${i}`] || 0),
            DiscountType: this.params[`disctype${i}`] || "fixed",
            ServiceCharge: this.params[`sc${i}`] != null ? Number(this.params[`sc${i}`]) : null,
          });
        }
        return { rowsAffected: [idxs.length] };
      }

      if (q.includes("-- Smart Removal") && q.includes("UPDATE RestaurantOrderCur")) {
        recomputeSqlTotals(this.params.orderId);
        const o = orders.find((x) => x.OrderId === this.params.orderId);
        if (this.params.isTakeaway === 0 || this.params.isTakeaway === false) {
          const tid = String(this.params.targetTableId || "").toUpperCase();
          const t = tables.find((x) => x.TableId.toUpperCase() === tid || x.TableNumber === this.params.targetTableNo);
          if (t && o) {
            t.CurrentOrderId = this.params.orderNo;
            t.TotalAmount = o.TotalAmount;
            t.Status = 1;
          }
        }
        return { rowsAffected: [1] };
      }

      // settlePaidQROrder queries
      if (q.includes("SELECT TOP 1 * FROM RestaurantOrderCur") && q.includes("OrderNumber = @orderNo")) {
        const ord = orders.find((o) => o.OrderNumber === this.params.orderNo || o.OrderId === this.params.orderNo);
        return { recordset: ord ? [ord] : [] };
      }

      if (q.includes("FROM SettlementHeader WITH (UPDLOCK, HOLDLOCK)")) {
        const sh = settlementHeaders.find((s) => s.BillNo === this.params.orderNo);
        return { recordset: sh ? [{ SettlementID: sh.SettlementID, BillNo: sh.BillNo }] : [] };
      }

      if (q.includes("SELECT TOP 1 StartDate FROM DateEntry")) {
        return { recordset: [{ StartDate: new Date("2026-12-15T00:00:00Z") }] };
      }

      if (q.includes("FROM RestaurantOrderDetailCur d") && q.includes("WHERE d.OrderId = @orderId")) {
        return { recordset: orderDetails.filter((d) => d.OrderId === this.params.orderId && d.StatusCode !== 0) };
      }

      if (q.includes("FROM [dbo].[Paymode]")) {
        return {
          recordset: [
            { Position: 1, PayMode: "CASH", Description: "CASH" },
            { Position: 7, PayMode: "YEAHPAY PAYNOW", Description: "Yeahpay Paynow" },
          ],
        };
      }

      if (q.includes("FROM UserMaster um")) {
        return { recordset: [{ UserId: "E1C268A2-8DA4-4CD6-8D54-5CDD800D3260" }] };
      }

      if (q.includes("SELECT TOP 1 TerminalCode FROM TerminalMaster")) {
        return { recordset: [{ TerminalCode: "SR" }] };
      }

      if (q.includes("SELECT TOP 1 TableNumber, DiningSection FROM TableMaster")) {
        const tid = String(this.params.tid || "").toUpperCase();
        const t = tables.find((x) => x.TableNumber.toUpperCase() === tid || x.TableId.toUpperCase() === tid);
        return { recordset: t ? [{ TableNumber: t.TableNumber, DiningSection: t.DiningSection }] : [] };
      }

      if (q.includes("INSERT INTO SettlementHeader")) {
        settlementHeaders.push({
          SettlementID: this.params.sid,
          BillNo: this.params.billNo,
          SubTotal: Number(this.params.subTotal),
          TotalTax: Number(this.params.totalTax),
          DiscountAmount: Number(this.params.discountAmount),
          ServiceCharge: Number(this.params.serviceCharge),
          TakeawayCharge: Number(this.params.takeawayCharge),
          RoundedBy: Number(this.params.roundedBy),
          SysAmount: Number(this.params.sysAmount),
          ManualAmount: Number(this.params.sysAmount),
          OrderType: this.params.orderType,
          TableNo: this.params.tableNo,
          Section: this.params.section,
        });
        return { rowsAffected: [1] };
      }

      if (q.includes("INSERT INTO RestaurantInvoice")) {
        const row = {
          RestaurantBillId: this.params.sid,
          OrderId: this.params.orderId,
          BillNumber: this.params.billNo,
          TotalLineItemAmount: Number(this.params.subTotal),
          TotalTax: Number(this.params.totalTax),
          DiscountAmount: Number(this.params.discountAmount),
          ServiceCharge: Number(this.params.serviceCharge),
          RoundedBy: Number(this.params.roundedBy),
          TotalAmount: Number(this.params.totalAmount),
        };
        invoices.push(row);
        invoiceCurs.push({ ...row });
        return { rowsAffected: [2] };
      }

      if (q.includes("INSERT INTO SettlementTotalSales")) {
        settlementTotalSales.push({
          SettlementID: this.params.sid,
          PayMode: this.params.pmName,
          SysAmount: Number(this.params.amount),
          ManualAmount: Number(this.params.amount),
          AmountDiff: 0,
        });
        settlementDetails.push({
          SettlementId: this.params.sid,
          Paymode: this.params.pmName,
          SysAmount: Number(this.params.amount),
          ManualAmount: Number(this.params.amount),
          SortageOrExces: 0,
        });
        settlementTranDetails.push({
          SettlementID: this.params.sid,
          PayMode: this.params.pmName,
          CashIn: Number(this.params.amount),
          CashOut: 0,
        });
        return { rowsAffected: [3] };
      }

      if (q.includes("INSERT INTO [dbo].[PaymentDetailCur]")) {
        const rec = {
          PaymentId: this.params.pid,
          RestaurantBillId: this.params.sid,
          Amount: Number(this.params.amount),
          ReferenceNumber: this.params.refNo,
        };
        paymentDetailCurs.push(rec);
        paymentDetails.push({ ...rec });
        paymentTxDetails.push({
          ReferenceId: this.params.sid,
          ReferenceNo: this.params.refNo,
          Amount: Number(this.params.amount),
        });
        return { rowsAffected: [3] };
      }

      if (q.includes("SELECT TOP 1 TableId, TableNumber, DiningSection") && q.includes("FROM TableMaster")) {
        const tid = String(this.params.tid || "").toUpperCase();
        const tno = String(this.params.tno || "").toUpperCase();
        const t = tables.find(
          (x) =>
            x.TableNumber.toUpperCase() === tid ||
            x.TableId.toUpperCase() === tid ||
            (tno && x.TableNumber.toUpperCase() === tno),
        );
        return { recordset: t ? [t] : [] };
      }

      if (q.includes("UPDATE RestaurantOrderCur") && q.includes("TotalAmount = CASE WHEN @paidAmt > 0")) {
        const o = orders.find((x) => x.OrderNumber === this.params.orderNo);
        if (o && Number(this.params.paidAmt) > 0) {
          o.TotalAmount = Number(this.params.paidAmt);
          o.StatusCode = 2;
        }
        return { rowsAffected: [o ? 1 : 0] };
      }

      if (q.includes("UPDATE TableMaster") && q.includes("TotalAmount = CASE WHEN @paidAmt > 0")) {
        const tid = String(this.params.tableId || "").toUpperCase();
        const t = tables.find((x) => x.TableId.toUpperCase() === tid);
        if (t && Number(this.params.paidAmt) > 0) {
          t.CurrentOrderId = this.params.orderNo;
          t.TotalAmount = Number(this.params.paidAmt);
          t.Status = 1;
        }
        return { rowsAffected: [t ? 1 : 0] };
      }

      return { recordset: [], rowsAffected: [0] };
    }
  }

  class MockTransaction {
    async begin() {}
    request() {
      return new MockRequest();
    }
    async commit() {}
    async rollback() {}
  }

  const mockSql = {
    NVarChar: () => "NVarChar",
    VarChar: () => "VarChar",
    UniqueIdentifier: "UniqueIdentifier",
    Decimal: () => "Decimal",
    Money: "Money",
    Int: "Int",
    Bit: "Bit",
    Date: "Date",
    DateTime: "DateTime",
    MAX: "MAX",
    Request: MockRequest,
    Transaction: MockTransaction,
  };

  const mockPool = {
    config: { database: "UCSPONDY" },
    request: () => new MockRequest(),
  };

  return {
    mockSql,
    mockPool,
    companySettings,
    tables,
    orders,
    orderDetails,
    settlementHeaders,
    invoices,
    invoiceCurs,
    settlementTotalSales,
    settlementDetails,
    settlementTranDetails,
    paymentDetails,
    paymentDetailCurs,
    paymentTxDetails,
  };
}

async function runTests() {
  const env = createMinimalSqlEnv({ GSTPercentage: 10, ServiceChargePercentage: 10, TWServiceChargePercentage: 0 });
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "mssql") return env.mockSql;
    if (request === "../config/db" || request.endsWith("\\config\\db")) {
      return { poolPromise: Promise.resolve(env.mockPool) };
    }
    if (request === "../utils/organizationHelper" || request.endsWith("organizationHelper")) {
      return { getActiveOrganization: async () => ({ businessUnitId: "B0000000-0000-0000-0000-000000000001" }) };
    }
    if (request === "../utils/settingsCache" || request.endsWith("settingsCache")) {
      return { getCompanySettings: async () => env.companySettings };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[require.resolve("../routes/orders")];
    const ordersRouter = require("../routes/orders");
    const { syncToProfessionalTables, settlePaidQROrder } = ordersRouter;

    // 1. Normal POS Dine-In (T4, Section 1 -> SC 10%, GST 10%)
    await syncToProfessionalTables(
      new env.mockSql.Transaction(),
      "10000000-0000-0000-0000-000000000004",
      "20261215-POS-DI",
      [{ DishId: "11111111-1111-1111-1111-111111111111", name: "Chicken Rice", qty: 1, price: 10, isServiceCharge: true, status: "SENT" }],
      "E1C268A2-8DA4-4CD6-8D54-5CDD800D3260",
      "2026-12-15",
      false,
    );
    const posDi = env.orders.find((o) => o.OrderNumber === "20261215-POS-DI");
    assert.strictEqual(posDi.IsTakeAway, false);
    assert.strictEqual(posDi.ServiceCharge, 1.0);
    assert.strictEqual(posDi.TotalTax, 1.1);
    assert.strictEqual(posDi.TotalAmount, 12.1);
    posDi.isOrderClosed = 1;
    console.log("PASS: 1. Normal POS Dine-In (SC=1.00, Tax=1.10, Total=12.10)");

    // 2. Normal POS Takeaway (TW3 GUID -> Section 4 -> Takeaway SC=0% when TWSC=0%)
    await syncToProfessionalTables(
      new env.mockSql.Transaction(),
      "40000000-0000-0000-0000-000000000003",
      "20261215-POS-TW",
      [{ DishId: "11111111-1111-1111-1111-111111111111", name: "Chicken Rice", qty: 1, price: 10, isServiceCharge: true, status: "SENT" }],
      "E1C268A2-8DA4-4CD6-8D54-5CDD800D3260",
      "2026-12-15",
      false,
    );
    const posTw = env.orders.find((o) => o.OrderNumber === "20261215-POS-TW");
    assert.strictEqual(posTw.IsTakeAway, true);
    assert.strictEqual(posTw.ServiceCharge, 0);
    assert.strictEqual(posTw.TotalTax, 1.0);
    assert.strictEqual(posTw.TotalAmount, 11.0);
    posTw.isOrderClosed = 1;
    console.log("PASS: 2. Normal POS Takeaway (TW3 GUID -> IsTakeAway=true, SC=0, Total=11.00)");

    // 3. Kiosk Dine-In (T4 + combo -> SC 10%, GST 10%)
    await syncToProfessionalTables(
      new env.mockSql.Transaction(),
      "10000000-0000-0000-0000-000000000004",
      "20261215-KIOSK-DI",
      [
        {
          DishId: "22222222-2222-2222-2222-222222222222",
          name: "Weekend Combo",
          qty: 1,
          price: 199,
          basePrice: 199,
          isCombo: true,
          isServiceCharge: true,
          comboSelections: [{ groupId: "G1", items: [{ dishId: "D1", name: "Pepsi", surcharge: 0 }] }],
          status: "SENT",
        },
      ],
      "E1C268A2-8DA4-4CD6-8D54-5CDD800D3260",
      "2026-12-15",
      "K",
      0,
      null,
      null,
      null,
      null,
      "K",
    );
    const kioskDi = env.orders.find((o) => o.OrderNumber === "20261215-KIOSK-DI");
    assert.strictEqual(kioskDi.IsTakeAway, false);
    assert.strictEqual(kioskDi.ServiceCharge, 19.9);
    assert.strictEqual(kioskDi.TotalTax, 21.89);
    assert.strictEqual(kioskDi.TotalAmount, 240.79);
    console.log("PASS: 3. Kiosk Dine-In combo (SC=19.90, Tax=21.89, Total=240.79)");

    // 4. Kiosk Takeaway with TW1 GUID + nested combo items (even when client item omitted isTakeaway=true) & TWSC=0%
    await syncToProfessionalTables(
      new env.mockSql.Transaction(),
      "40000000-0000-0000-0000-000000000001", // TW1 GUID
      "20261215-KIOSK-TW0",
      [
        {
          DishId: "22222222-2222-2222-2222-222222222222",
          name: "Weekend Combo",
          qty: 1,
          price: 199,
          basePrice: 199,
          isCombo: true,
          isTakeaway: false,
          isServiceCharge: true,
          comboSelections: [
            {
              groupId: "G1",
              items: [
                {
                  dishId: "D1",
                  name: "Burger",
                  comboSelections: [{ groupId: "G2", items: [{ dishId: "D2", name: "Cheese" }] }],
                },
              ],
            },
          ],
          status: "SENT",
        },
        { DishId: "33333333-3333-3333-3333-333333333333", name: "7up", qty: 1, price: 2, isTakeaway: false, status: "SENT" },
      ],
      "E1C268A2-8DA4-4CD6-8D54-5CDD800D3260",
      "2026-12-15",
      "K",
      0,
      null,
      null,
      null,
      null,
      "K",
    );
    const kioskTw0 = env.orders.find((o) => o.OrderNumber === "20261215-KIOSK-TW0");
    assert.strictEqual(kioskTw0.IsTakeAway, true, "TW1 GUID must set IsTakeAway=true");
    assert.strictEqual(kioskTw0.ServiceCharge, 0, "TWSC=0% -> ServiceCharge=0");
    assert.strictEqual(kioskTw0.TotalTax, 20.1);
    assert.strictEqual(kioskTw0.TotalAmount, 221.1);
    const tw0ComboDetail = env.orderDetails.find((d) => d.OrderNumber === "20261215-KIOSK-TW0" && d.DishName === "Weekend Combo");
    assert.strictEqual(tw0ComboDetail.isTakeAway, true);
    const parsedTw0 = JSON.parse(tw0ComboDetail.ComboDetailsJSON);
    assert.strictEqual(parsedTw0.groups[0].items[0].isTakeaway, true);
    assert.strictEqual(parsedTw0.groups[0].items[0].comboSelections[0].items[0].isTakeaway, true);
    console.log("PASS: 4. Kiosk Takeaway TW1 GUID + nested combo propagation at TWSC=0% (Total=221.10)");

    // 5. Successful online payment settlement & reconciliation
    const settledOk = await settlePaidQROrder(env.mockPool, "20261215-KIOSK-TW0", "Yeahpay Paynow", 221.1);
    assert.strictEqual(settledOk.success, true);
    assert.strictEqual(settledOk.reconciliationStatus, "MATCHED");
    assert.strictEqual(settledOk.needsReview, false);
    const shOk = env.settlementHeaders.find((s) => s.BillNo === "20261215-KIOSK-TW0");
    const invOk = env.invoices.find((i) => i.BillNumber === "20261215-KIOSK-TW0");
    const ptdOk = env.paymentTxDetails.find((p) => p.ReferenceNo === "20261215-KIOSK-TW0");
    assert.strictEqual(shOk.SysAmount, 221.1);
    assert.strictEqual(invOk.TotalAmount, 221.1);
    assert.strictEqual(ptdOk.Amount, 221.1);
    console.log("PASS: 5. Successful online payment settled & reconciled across Header/Invoice/PTD");

    // 6. Duplicate payment callback protection (alreadySettled idempotency lock)
    const dupRes = await settlePaidQROrder(env.mockPool, "20261215-KIOSK-TW0", "Yeahpay Paynow", 221.1);
    assert.strictEqual(dupRes.success, true);
    assert.strictEqual(dupRes.alreadySettled, true);
    assert.strictEqual(env.settlementHeaders.filter((s) => s.BillNo === "20261215-KIOSK-TW0").length, 1);
    assert.strictEqual(env.paymentTxDetails.filter((p) => p.ReferenceNo === "20261215-KIOSK-TW0").length, 1);
    console.log("PASS: 6. Duplicate payment callback prevented by SettlementHeader idempotency lock");

    // 7. Takeaway with non-zero TWServiceChargePercentage (5%) — proves SC is NOT unconditionally disabled
    env.companySettings.TWServiceChargePercentage = 5;
    await syncToProfessionalTables(
      new env.mockSql.Transaction(),
      "40000000-0000-0000-0000-000000000003", // TW3 GUID
      "20261215-KIOSK-TW5",
      [{ DishId: "22222222-2222-2222-2222-222222222222", name: "Weekend Combo", qty: 1, price: 200, isCombo: true, isServiceCharge: true, status: "SENT" }],
      "E1C268A2-8DA4-4CD6-8D54-5CDD800D3260",
      "2026-12-15",
      "K",
    );
    const kioskTw5 = env.orders.find((o) => o.OrderNumber === "20261215-KIOSK-TW5");
    assert.strictEqual(kioskTw5.IsTakeAway, true);
    assert.strictEqual(kioskTw5.ServiceCharge, 10.0, "5% TWServiceChargePercentage must apply (200 * 5% = 10.00)");
    assert.strictEqual(kioskTw5.TotalTax, 21.0, "(200 + 10) * 10% = 21.00");
    assert.strictEqual(kioskTw5.TotalAmount, 231.0);
    console.log("PASS: 7. Non-zero TWServiceChargePercentage (5%) respected on Takeaway (SC=10.00, Total=231.00)");
    env.companySettings.TWServiceChargePercentage = 0;

    // 8. Payment amount mismatch -> keeps SysAmount consistent with components, preserves full verified payment, flags review, does not corrupt SortageOrExces/AmountDiff
    env.orders.push({
      OrderId: "99999999-9999-9999-9999-999999999999",
      OrderNumber: "20261215-MISMATCH",
      Tableno: "TW3",
      StatusCode: 2,
      isOrderClosed: 0,
      BusinessUnitId: "B0000000-0000-0000-0000-000000000001",
      IsTakeAway: true,
      TotalLineItemAmount: 201,
      TotalAmountLessFreight: 201,
      DiscountAmount: 0,
      ServiceCharge: 19.9,
      TakeawayCharge: 0,
      TotalTax: 22.09,
      RoundedBy: 0,
      TotalAmount: 242.99,
      entry_status: "K",
    });
    const misRes = await settlePaidQROrder(env.mockPool, "20261215-MISMATCH", "Yeahpay Paynow", 221.1);
    assert.strictEqual(misRes.success, true);
    assert.strictEqual(misRes.reconciliationStatus, "FLAGGED_MISMATCH");
    assert.strictEqual(misRes.needsReview, true);
    assert.strictEqual(misRes.expectedTotal, 242.99);
    assert.strictEqual(misRes.verifiedAmount, 221.1);
    assert.strictEqual(misRes.discrepancy, -21.89);

    const shMis = env.settlementHeaders.find((s) => s.BillNo === "20261215-MISMATCH");
    const stsMis = env.settlementTotalSales.find((s) => s.SettlementID === shMis.SettlementID);
    const sdMis = env.settlementDetails.find((s) => s.SettlementId === shMis.SettlementID);
    const ptdMis = env.paymentTxDetails.find((p) => p.ReferenceNo === "20261215-MISMATCH");
    assert.strictEqual(shMis.SysAmount, 242.99, "SysAmount must NEVER silently overwrite while keeping inconsistent components");
    assert.strictEqual(ptdMis.Amount, 221.1, "Verified gateway payment must be preserved in PaymentTransactionDetails");
    assert.strictEqual(stsMis.AmountDiff, 0, "AmountDiff/SortageOrExces must not classify digital diff as physical cash variance");
    assert.strictEqual(sdMis.SortageOrExces, 0);

    // 9. Missing verified payment must NOT substitute expectedTotal as a collection
    const blockedRes = await settlePaidQROrder(env.mockPool, "20261215-KIOSK-TW5", "Yeahpay Paynow", null);
    assert.strictEqual(blockedRes.success, false);
    assert.strictEqual(blockedRes.blocked, true);
    assert.strictEqual(env.settlementHeaders.filter((s) => s.BillNo === "20261215-KIOSK-TW5").length, 0);
    console.log("PASS: 8 & 9. Payment mismatch preserves components + verified payment without cash-variance semantics; missing payment blocked");

    console.log("\nALL 9 MINIMAL TARGETED REGRESSION TESTS PASSED (0 failures, 0 skipped)");
  } finally {
    Module._load = origLoad;
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("TEST FAILURE:", err);
    process.exit(1);
  });
