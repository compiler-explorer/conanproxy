--------------------------------------------------------------------------------
-- Up
--------------------------------------------------------------------------------

-- /failures lists every failed build with its build_dt, which the index from 005 doesn't have. No commithash
-- here: that column comes after `logging`, so indexing it means reading every log in the database.

CREATE INDEX IF NOT EXISTS idx_latest_failures
    ON latest(library, library_version, success, compiler, compiler_version, arch, libcxx, compiler_flags, build_dt);

-- Paths that public-export.js still has to copy to the public bucket. Queueing a path again gives it a new
-- id, so a change that arrives while the path is being copied is not lost.

CREATE TABLE pending_exports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE
);

INSERT INTO pending_exports (path)
    SELECT 'getlogging/' || library || '/' || library_version || '/' || CASE arch WHEN '' THEN ' ' ELSE arch END || '/' || build_dt AS path
      FROM latest
     WHERE success=0
     GROUP BY path
     ORDER BY MIN(build_dt);

--------------------------------------------------------------------------------
-- Down
--------------------------------------------------------------------------------

DROP TABLE pending_exports;
DROP INDEX IF EXISTS idx_latest_failures;
