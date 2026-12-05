-- ============================================================================
-- 001_schema_migrations.sql (UNEXECUTED - FOR REVIEW ONLY)
-- Note: __MigrationHistory exists in UCSPONDY (likely EF). Keep SchemaMigrations
-- separate until EF ownership of __MigrationHistory is verified.
-- ============================================================================

IF OBJECT_ID(N'[dbo].[SchemaMigrations]', N'U') IS NULL
BEGIN
  CREATE TABLE [dbo].[SchemaMigrations] (
    [MigrationId] NVARCHAR(128) NOT NULL PRIMARY KEY,
    [Checksum] CHAR(64) NOT NULL,
    [AppliedAt] DATETIME2(3) NOT NULL CONSTRAINT [DF_SchemaMigrations_AppliedAt] DEFAULT SYSUTCDATETIME(),
    [AppliedBy] NVARCHAR(128) NULL
  );
END;

-- ROLLBACK:
-- DROP TABLE IF EXISTS [dbo].[SchemaMigrations];
