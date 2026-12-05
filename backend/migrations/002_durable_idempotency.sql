-- ============================================================================
-- 002_durable_idempotency.sql (UNEXECUTED - FOR REVIEW ONLY)
-- Requires: 001_schema_migrations.sql
-- Clustered PK key size: 64*2 + 10*2 + 200*2 + 128*2 = 804 bytes (<= 900B limit).
-- Feature remains disabled (USE_DURABLE_IDEMPOTENCY=false) until applied & verified.
-- ============================================================================

IF OBJECT_ID(N'[dbo].[ApiIdempotencyKeys]', N'U') IS NULL
BEGIN
  CREATE TABLE [dbo].[ApiIdempotencyKeys] (
    [TenantDb] NVARCHAR(64) NOT NULL,
    [Method] NVARCHAR(10) NOT NULL,
    [RoutePath] NVARCHAR(200) NOT NULL,
    [IdempotencyKey] NVARCHAR(128) NOT NULL,
    [ActorScope] NVARCHAR(128) NOT NULL,
    [PayloadHash] CHAR(64) NOT NULL,
    [State] NVARCHAR(24) NOT NULL, -- IN_PROGRESS | COMMITTED | ROLLED_BACK | UNKNOWN
    [OwnerToken] NVARCHAR(64) NOT NULL,
    [StatusCode] INT NULL,
    [ResponseBody] NVARCHAR(MAX) NULL,
    [ExpiresAt] DATETIME2(3) NOT NULL,
    [CreatedAt] DATETIME2(3) NOT NULL CONSTRAINT [DF_ApiIdempotencyKeys_CreatedAt] DEFAULT SYSUTCDATETIME(),
    [UpdatedAt] DATETIME2(3) NOT NULL CONSTRAINT [DF_ApiIdempotencyKeys_UpdatedAt] DEFAULT SYSUTCDATETIME(),
    CONSTRAINT [PK_ApiIdempotencyKeys] PRIMARY KEY CLUSTERED ([TenantDb], [Method], [RoutePath], [IdempotencyKey])
  );

  CREATE NONCLUSTERED INDEX [IX_ApiIdempotencyKeys_State_ExpiresAt]
    ON [dbo].[ApiIdempotencyKeys] ([State], [ExpiresAt]);
END;

-- Retention rule: Only purge rows where State IN ('COMMITTED', 'ROLLED_BACK') AND ExpiresAt < SYSUTCDATETIME().
-- NEVER auto-purge IN_PROGRESS or UNKNOWN rows without operator reconciliation.

-- ROLLBACK:
-- DROP INDEX IF EXISTS [IX_ApiIdempotencyKeys_State_ExpiresAt] ON [dbo].[ApiIdempotencyKeys];
-- DROP TABLE IF EXISTS [dbo].[ApiIdempotencyKeys];
