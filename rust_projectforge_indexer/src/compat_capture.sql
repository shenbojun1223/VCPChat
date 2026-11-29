CREATE TABLE IF NOT EXISTS captures (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    root TEXT NOT NULL,
    reason TEXT NOT NULL,
    maid TEXT,
    todo_id INTEGER,
    baseline_node INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    batch_id INTEGER REFERENCES batches(id),
    created_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE(project_id, request_id)
);
CREATE TABLE IF NOT EXISTS capture_files (
    capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    before_hash TEXT,
    PRIMARY KEY(capture_id, file_path)
);
CREATE TABLE IF NOT EXISTS compat_fence (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, high_water INTEGER NOT NULL CHECK(high_water > 0));

CREATE TABLE IF NOT EXISTS compat_op_owner(operation_id TEXT PRIMARY KEY,stamp TEXT NOT NULL);
