-- ============================================================================
-- 003_domain_outbox.sql (UNEXECUTED - FOR REVIEW ONLY)
-- Requires: 001_schema_migrations.sql, 002_durable_idempotency.sql
-- Note: Outbox insertion alone is not delivery; dispatcher/worker is deferred
-- until PrintJobQueue and POS_SyncQueue contracts are inspected.
-- ============================================================================

IF OBJECT_ID(N'[dbo].[DomainOutbox]', N'U') IS NULL
BEGIN
  CREATE TABLE [dbo].[DomainOutbox] (
    [OutboxId] UNIQUEIDENTIFIER NOT NULL CONSTRAINT [DF_DomainOutbox_OutboxId] DEFAULT NEWSEQUENTIALID() PRIMARY KEY,
    [TenantDb] NVARCHAR(64) NOT NULL,
    [EventType] NVARCHAR(64) NOT NULL,
    [AggregateId] NVARCHAR(100) NOT NULL,
    [DeduplicationKey] NVARCHAR(150) NOT NULL,
    [PayloadJson] NVARCHAR(MAX) NOT NULL,
    [Status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_DomainOutbox_Status] DEFAULT N'PENDING', -- PENDING | CLAIMED | PUBLISHED | DEAD_LETTER
    [AttemptCount] INT NOT NULL CONSTRAINT [DF_DomainOutbox_AttemptCount] DEFAULT 0,
    [LeaseOwner] NVARCHAR(64) NULL,
    [LeaseExpiresAt] DATETIME2(3) NULL,
    [NextAttemptAt] DATETIME2(3) NOT NULL CONSTRAINT [DF_DomainOutbox_NextAttemptAt] DEFAULT SYSUTCDATETIME(),
    [CreatedAt] DATETIME2(3) NOT NULL CONSTRAINT [DF_DomainOutbox_CreatedAt] DEFAULT SYSUTCDATETIME(),
    [PublishedAt] DATETIME2(3) NULL
  );

  CREATE UNIQUE NONCLUSTERED INDEX [UX_DomainOutbox_Tenant_Event_Dedup]
    ON [dbo].[DomainOutbox] ([TenantDb], [EventType], [DeduplicationKey]);

  CREATE NONCLUSTERED INDEX [IX_DomainOutbox_Status_NextAttempt]
    ON [dbo].[DomainOutbox] ([Status], [NextAttemptAt], [LeaseExpiresAt]);
END;

-- ROLLBACK:
-- DROP INDEX IF EXISTS [IX_DomainOutbox_Status_NextAttempt] ON [dbo].[DomainOutbox];
-- DROP INDEX IF EXISTS [UX_DomainOutbox_Tenant_Event_Dedup] ON [dbo].[DomainOutbox];
-- DROP TABLE IF EXISTS [dbo].[DomainOutbox];
