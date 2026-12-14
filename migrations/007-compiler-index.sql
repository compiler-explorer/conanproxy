--------------------------------------------------------------------------------
-- Up
--------------------------------------------------------------------------------

-- /clearbuildstatusforcompiler deletes by (compiler, compiler_version), but no
-- index starts with either column, so every call scanned the whole `latest`
-- table: about half a minute of disk reads each on the conan node's gp2 volume.
-- All queries share one SQLite connection, so a batch of these calls (31 on
-- 13 Dec 2026, from `ce_install build-status clear-for-compiler`) queued
-- behind each other and stalled the proxy, healthcheck included, for twelve
-- minutes.

CREATE INDEX IF NOT EXISTS idx_latest_compiler ON latest(compiler, compiler_version);

--------------------------------------------------------------------------------
-- Down
--------------------------------------------------------------------------------

DROP INDEX IF EXISTS idx_latest_compiler;
