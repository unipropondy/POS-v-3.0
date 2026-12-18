# Settlement Module — Complete Architecture & Implementation Guide

This document describes the end-to-end Settlement design (SQL tables, backend APIs, frontend calculations, cash drawer reconciliation, credit tracking, and thermal/HTML printing) used in POSv3 so you can adapt it cleanly for your **Carwash Billing Software**.

---

## 1. Core Database Tables (SQL Server)

| Table | Purpose | Key Columns |
| :--- | :--- | :--- |
| **`DateEntry`** | Tracks the currently active business date (`Day Start` → `Day End`). | `StartDate`, `username`, `CreatedBy`, `CreatedDate` |
| **`BusinessDayLog`** | Audit log of when each business day started and ended. | `BusinessDate`, `StartedAt`, `StartedBy`, `EndedAt`, `EndedBy` |
| **`BusinessDayAuditLog`** | Event-level log (`DAY_START`, `DAY_END`). | `BusinessDate`, `EventType`, `EventTime`, `ActionBy` |
| **`SettlementHeader`** | One row per settled bill/invoice (sales components & net total). | `SettlementId`, `OrderId`, `BillNo`, `start_date`, `SubTotal`, `DiscountAmount`, `ServiceCharge`, `AdditionalServiceCharge`, `TakeawayCharge`, `TaxAmount` (GST), `RoundedBy`, `Tips`, `SysAmount` (Net Total), `ManualAmount`, `IsCancelled`, `TerminalCode`, `UserId` |
| **`PaymentTransactionDetails`** | Authoritative payment movement rows per bill or ledger repayment. | `ReferenceId`, `ReferenceType` (`'BILL'` or `'MEMBER'`), `PaymentMode` / `PaymodeId`, `Amount`, `start_date`, `TerminalCode`, `UserId` |
| **`PaymentDetailCur`** | Active-shift/fallback payment rows (for bills settled before final archive). | `RestaurantBillId`, `Paymode`, `PaidAmount`, `start_date` |
| **`CustomerCreditTransactions`** | Tracks credit issued (`CREDIT_SALE`) and credit repaid (`SETTLEMENT` / `PAYMENT`). | `MemberId`, `SettlementId`, `BillNo`, `TransactionType`, `BillAmount`, `PaidAmount`, `OutstandingAmount`, `Status`, `CustomerType` (`'CREDIT'` / `'MEMBER'`), `start_date` |
| **`Transactions`** | Manual cash drawer movements (`Cash In` / `Cash Out`, e.g., petty cash, float top-up, payout). | `TransactionId`, `TransactionType` (`'IN'` / `'OUT'`), `Amount`, `Reason`, `CashInType` (`'MANUAL'` / `'LEDGER'`), `start_date`, `TerminalCode`, `UserId` |
| **`OpeningCashDenomination`** | Stores note/coin counts for both Opening Float (`OPEN`) and Closing Count (`CLOSE`). | `BusinessDate`, `Type` (`'OPEN'` / `'CLOSE'`), `CurrencyValue`, `NoteCount`, `TotalAmount`, `ScreenType` |

---

## 2. Backend API Endpoints

### A. Sales & Payment Aggregation (`backend/routes/settlement.js`)
1. **`GET /api/settlement/total-sales/:terminal`**
   - Queries `SettlementHeader` (`WHERE IsCancelled = 0 AND start_date BETWEEN @fromDate AND @toDate`).
   - Returns:
     - `SubTotal` (Gross Sales)
     - `DiscountAmount` (Bill-level discounts)
     - `ServiceCharge` + `AdditionalServiceCharge`
     - `TakeawayCharge`
     - `TaxAmount` (GST)
     - `RoundedBy` (Round Off)
     - `Tips`
     - `NetTotal` = `SUM(SysAmount)`

2. **`GET /api/settlement/payment/:terminal/:userId`**
   - **Bill Payments**: Aggregates `PaymentTransactionDetails` (`ReferenceType = 'BILL'`) joined with `SettlementHeader` (`IsCancelled = 0`), plus any fallback rows in `PaymentDetailCur` not yet in `PaymentTransactionDetails`.
     - **Important**: Excludes `CREDIT` (unpaid receivables) from `PAYMENT MOVEMENTS`, while **including** `CASH`, `CARD`, `MEMBER` (prepaid wallet), QR/Online, and `FOC`.
   - **Credit Activity**:
     - `creditOutstanding`: Queries `CustomerCreditTransactions` (`CustomerType = 'CREDIT'`) for `Issued Today` (`BillAmount`), `PaidAmount`, and `Unpaid Today` (`OutstandingAmount`).
     - `ledgerPayments`: Queries `PaymentTransactionDetails` (`ReferenceType = 'MEMBER'`) / `CustomerCreditTransactions` for prior credit bills settled today (e.g., `Credit Settlement - CASH`, `Credit Settlement - CARD`).

3. **`GET /api/settlement/transactions/:terminal/:userId`**
   - Queries `Transactions` for manual `IN` (Cash In) and `OUT` (Cash Out) entries for the business date.

4. **`GET /api/settlement/sales-summary/:terminal`** & **`GET /api/settlement/users-settlement`**
   - Returns per-cashier bill counts and net sales (`TotalSales`, `BillCount`) for the Cashier Breakdown table and user dropdown filter.

---

### B. Cash Drawer, Denominations & Business Day (`backend/routes/settlementRoutes.js`)
1. **Business Day Lifecycle**:
   - `GET /api/settlement/active-day` — returns current `StartDate` from `DateEntry`.
   - `POST /api/settlement/day-start` — inserts `DateEntry` + logs `BusinessDayLog` & `BusinessDayAuditLog`.
   - `POST /api/settlement/day-end` — closes `BusinessDayLog` (`EndedAt`, `EndedBy`) and clears `DateEntry`.
   - `GET /api/settlement/day-log` / `GET /api/settlement/day-history` — returns day start/end timestamps and history.

2. **Denominations (Opening Float & Closing Count)**:
   - `GET /api/settlement/denominations?type=OPEN|CLOSE&date=YYYY-MM-DD` — reads `OpeningCashDenomination`.
   - `POST /api/settlement/save-denominations` — saves `{ CurrencyValue, NoteCount, TotalAmount }` inside a transaction.

3. **Manual Cash In / Cash Out**:
   - `GET /api/settlement/cash-in/:terminal`, `POST /api/settlement/cash-in`, `PUT /api/settlement/cash-in/:id`, `DELETE /api/settlement/cash-in/:id`
   - `GET /api/settlement/cash-out/:terminal`, `POST /api/settlement/cash-out`, `PUT /api/settlement/cash-out/:id`, `DELETE /api/settlement/cash-out/:id`

---

## 3. Frontend Formulas & Reconciliation (`frontend/app/menu/settlement.tsx`)

### A. Sales Summary (Left Panel)
| Field | Formula / Source |
| :--- | :--- |
| **Sales Total** | `totalSales.SubTotal` (net of item-level discounts) |
| **Total Discount** | `-totalSales.DiscountAmount` (bill-level discounts) |
| **Service Charge** | `totalSales.ServiceCharge + totalSales.AdditionalServiceCharge` |
| **Takeaway / Extra Charge** | `totalSales.TakeawayCharge` (optional for carwash: e.g., pickup/delivery fee) |
| **GST** | `totalSales.TaxAmount` |
| **Round Off** | `totalSales.RoundedBy` |
| **Tips** | `totalSales.Tips` |
| **Net Sales** | `totalSales.NetTotal` (= `Sales Total - Discount + Service + Extra + GST + RoundOff + Tips`) |

---

### B. Payment Movements & Credit Activity (Right Panel)
1. **Direct Payment Movements**:
   - Sum of each collected paymode (`CASH`, `CARD`, `MEMBER`, `PayNow`, `FOC`, etc.) + `Credit Settlement - <MODE>` (repayments of credit collected today).
   - **Rule**: Do **not** include `Credit Issued` (`Unpaid Today`) inside `TOTAL MOVEMENTS` — `Credit Issued` is an unpaid receivable, not money collected.
2. **Credit Activity (Informational Section)**:
   - `Issued Today` = total credit bills created today.
   - `Settled Today` = `Math.max(paymentsCreditSettled, ledgerCashIn)` (do **not** add `ledgerCashIn + creditSettlementCashFromPayments` or it double-counts!).
   - `Unpaid Today` = credit bills from today still unpaid.
3. **Total Movements**:
   ```ts
   totalMovements = sum(allCollectedPaymentsIncludingCreditSettlements)
   ```
4. **Reconciliation Equation (How Net Sales relates to Total Movements)**:
   ```text
   Net Sales = Total Movements - Prior Credit Settled Today + Unpaid Credit Issued Today
   ```

---

### C. Cash Drawer, Expected Cash & Variance
1. **Cash Sales**: Sum of `CASH` payments from today's sales.
2. **Credit Settlement (Cash)**:
   ```ts
   effectiveLedgerCashIn = Math.max(ledgerCashIn, creditSettlementCashFromPayments)
   ```
   *(Prevents double-counting when both `Transactions` and `PaymentTransactionDetails` record the same cash credit repayment.)*
3. **Cash In (Drawer)**:
   ```ts
   totalCashIn = displayOpeningAmount + salesCash + effectiveLedgerCashIn + manualCashIn + cashInTransactionsSum
   ```
4. **Cash Out (Drawer)**:
   ```ts
   totalCashOutSum = totalCashOut + cashOutTransactionsSum
   ```
5. **Expected Drawer Cash**:
   ```ts
   expectedDrawerCash = totalCashIn - totalCashOutSum
   ```
   *(Note: `CARD`, `MEMBER`, and `PayNow` are **never** included in `Expected Drawer Cash`.)*
6. **Actual Closing Amount**:
   - Sum of entered closing denominations (`SUM(CurrencyValue * NoteCount)`) or manually entered closing cash.
7. **Variance (Surplus / Shortage)**:
   ```ts
   variance = totalClosing - expectedDrawerCash
   // variance === 0  -> Balanced
   // variance > 0    -> Surplus (+green)
   // variance < 0    -> Shortage (-red)
   ```

---

## 4. Adapting This for Your Carwash Billing Software

For a Carwash POS, you can simplify or keep the same structure:
1. **Tables you need**:
   - `Invoices` (Header: `SubTotal`, `DiscountAmount`, `TaxAmount`, `NetTotal`, `PaymentStatus`, `BusinessDate`, `CashierId`, `IsCancelled`)
   - `InvoicePayments` (`InvoiceId`, `PaymentMode` — `CASH`, `CARD`, `PAYNOW`, `MEMBER`, `CREDIT`, `Amount`, `BusinessDate`)
   - `CashDrawerTransactions` (`Type`: `OPEN` / `CASH_IN` / `CASH_OUT` / `CLOSE`, `Amount`, `Reason`, `BusinessDate`, `CashierId`)
   - `CashDenominations` (`BusinessDate`, `Type`: `OPEN` / `CLOSE`, `DenominationValue`, `Count`)
   - `BusinessDays` (`BusinessDate`, `StartedAt`, `StartedBy`, `EndedAt`, `EndedBy`)
2. **Optional for Carwash**:
   - Keep `ServiceCharge` / `TakeawayCharge` only if you charge valet/pickup fees.
   - Keep `CustomerCreditTransactions` only if you have fleet/corporate monthly credit accounts; otherwise `InvoicePayments` alone handles everything.
3. **Golden Rules to Avoid Mismatches**:
   - Always calculate `Net Sales` from `Invoices.NetTotal` (and ensure `SubTotal - Discount + Tax + RoundOff = NetTotal` on every invoice).
   - Never mix `CARD`/`PayNow`/`MEMBER` into `Expected Drawer Cash`.
   - Deduplicate `Credit Settlement - CASH` so it is counted once in `TOTAL MOVEMENTS` and once in `Expected Drawer Cash`.
   - When printing (HTML or ESC/POS thermal), pass the exact same `printNetSales` and `displayCashInCard` values used on the UI so the slip always matches the screen.
