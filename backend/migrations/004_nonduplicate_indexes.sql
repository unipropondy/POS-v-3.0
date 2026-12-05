-- ============================================================================
-- 004_nonduplicate_indexes.sql (UNEXECUTED - FOR REVIEW ONLY)
-- Checked against UCSPONDY metadata (Report 15):
--   * Skips SettlementHeader(BillNo) - nonunique index already exists.
--   * Skips OrderSequences(RestaurantId, SequenceDate) - composite PK exists.
--   * Skips RestaurantOrderCur(OrderNumber / table+status) - indexes exist.
--   * Skips PrintJobQueue(StoreId, Status) - IX_PrintJobQueue_Store_Status exists.
-- ============================================================================

-- 1. RestaurantOrderDetailCur: supports sales.js (StatusCode=0 void sum) & orders.js (StatusCode<>0 / =1 updates)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_RestaurantOrderDetailCur_OrderId_StatusCode'
    AND object_id = OBJECT_ID(N'[dbo].[RestaurantOrderDetailCur]')
)
BEGIN
  CREATE NONCLUSTERED INDEX [IX_RestaurantOrderDetailCur_OrderId_StatusCode]
    ON [dbo].[RestaurantOrderDetailCur] ([OrderId], [StatusCode])
    INCLUDE ([TotalDetailLineAmount], [Quantity]);
END;

-- 2. RestaurantInvoice: supports sales.js split-bill COUNT(*) WITH (UPDLOCK, HOLDLOCK) & post-save check
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_RestaurantInvoice_OrderId'
    AND object_id = OBJECT_ID(N'[dbo].[RestaurantInvoice]')
)
BEGIN
  CREATE NONCLUSTERED INDEX [IX_RestaurantInvoice_OrderId]
    ON [dbo].[RestaurantInvoice] ([OrderId]);
END;

-- 3. TableMaster: supports orders.js CurrentOrderId lookup & takeaway release
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = N'IX_TableMaster_CurrentOrderId'
    AND object_id = OBJECT_ID(N'[dbo].[TableMaster]')
)
BEGIN
  CREATE NONCLUSTERED INDEX [IX_TableMaster_CurrentOrderId]
    ON [dbo].[TableMaster] ([CurrentOrderId])
    INCLUDE ([TableId], [TableNumber], [DiningSection])
    WHERE [CurrentOrderId] IS NOT NULL;
END;

-- ROLLBACK:
-- DROP INDEX IF EXISTS [IX_TableMaster_CurrentOrderId] ON [dbo].[TableMaster];
-- DROP INDEX IF EXISTS [IX_RestaurantInvoice_OrderId] ON [dbo].[RestaurantInvoice];
-- DROP INDEX IF EXISTS [IX_RestaurantOrderDetailCur_OrderId_StatusCode] ON [dbo].[RestaurantOrderDetailCur];
