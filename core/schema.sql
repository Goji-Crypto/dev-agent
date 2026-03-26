-- ============================================================
-- Agent SQLite Schema
-- All state for the autonomous dev agent lives here.
-- ============================================================

PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

-- ------------------------------------------------------------
-- Credentials (encrypted at rest)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credentials (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL UNIQUE,        -- e.g. JIRA_API_TOKEN
    encrypted_val TEXT NOT NULL,               -- AES-256-GCM ciphertext (base64)
    iv            TEXT NOT NULL,               -- GCM nonce (base64)
    tag           TEXT NOT NULL,               -- GCM auth tag (base64)
    description   TEXT,
    last_rotated  TEXT DEFAULT (datetime('now')),
    created_at    TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Installed packages (manifest tracking)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS installed_packages (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    type          TEXT NOT NULL CHECK(type IN ('cli','npm','pip','claude_helper','api_integration')),
    version       TEXT,
    install_cmd   TEXT,
    status        TEXT DEFAULT 'installed' CHECK(status IN ('installed','pending_credential','removed_upstream','failed')),
    manifest_sha  TEXT,                        -- SHA of manifest when this was installed
    installed_at  TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now')),
    UNIQUE(name, type)
);

-- ------------------------------------------------------------
-- Manifest sync log
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS manifest_syncs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    manifest_sha  TEXT NOT NULL,
    triggered_by  TEXT CHECK(triggered_by IN ('startup','manual','scheduled')),
    delta_count   INTEGER DEFAULT 0,           -- how many new objects found
    removed_count INTEGER DEFAULT 0,
    status        TEXT DEFAULT 'ok' CHECK(status IN ('ok','error','skipped')),
    error_msg     TEXT,
    synced_at     TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Jira tickets cache
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tickets (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    jira_key        TEXT NOT NULL UNIQUE,      -- e.g. PROJ-123
    summary         TEXT NOT NULL,
    description     TEXT,
    priority        TEXT,                      -- Critical / High / Medium / Low
    priority_rank   INTEGER,                   -- numeric for sorting (1=highest)
    status          TEXT,                      -- Jira status field
    assignee        TEXT,
    labels          TEXT,                      -- JSON array
    issue_type      TEXT,
    story_points    REAL,
    fetched_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Agent task lifecycle
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    jira_key        TEXT NOT NULL,
    title           TEXT NOT NULL,
    execution_plan  TEXT,                      -- JSON: steps Claude generated
    status          TEXT DEFAULT 'planned'
                        CHECK(status IN (
                            'planned',                  -- plan generated, awaiting user
                            'selected',                 -- user chose this task
                            'executing',                -- Claude Code running
                            'completed',                -- execution finished cleanly
                            'completed_with_concerns',  -- done but Claude flagged issues
                            'blocked',                  -- Claude hit an unresolvable blocker
                            'needs_context',            -- Claude needs human input to proceed
                            'verified',                 -- human verified
                            'failed',                   -- execution error / crash
                            'deferred',                 -- user skipped for now
                            'backlog'                   -- discovered during another task
                        )),
    source          TEXT DEFAULT 'jira'
                        CHECK(source IN ('jira','discovered')),
    parent_task_id  INTEGER REFERENCES tasks(id),  -- if discovered during another task
    dry_run_output  TEXT,                      -- what Claude planned before executing
    execution_log   TEXT,                      -- stdout/stderr from execution
    git_diff_ref    TEXT,                      -- snapshot ref for rollback
    token_cost      INTEGER DEFAULT 0,         -- Claude API tokens used
    started_at      TEXT,
    completed_at    TEXT,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Task label audit trail
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_labels (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     INTEGER NOT NULL REFERENCES tasks(id),
    jira_key    TEXT NOT NULL,
    label       TEXT NOT NULL,                 -- AI_Generated / ai_completed / verified
    applied_at  TEXT DEFAULT (datetime('now')),
    applied_by  TEXT DEFAULT 'agent'           -- agent or human
);

-- ------------------------------------------------------------
-- Backlog silo (discovered work)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS backlog (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    title           TEXT NOT NULL,
    description     TEXT,
    discovered_from TEXT,                      -- jira_key of parent task
    suggested_type  TEXT,                      -- bug / feature / chore / docs
    priority_hint   TEXT,
    jira_key        TEXT,                      -- set once pushed to Jira
    status          TEXT DEFAULT 'pending'
                        CHECK(status IN ('pending','pushed_to_jira','dismissed')),
    created_at      TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Notifications log
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notifications (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event       TEXT NOT NULL,                 -- task_completed / update_found / error / etc.
    channel     TEXT NOT NULL CHECK(channel IN ('slack','console','sound')),
    payload     TEXT,                          -- JSON
    status      TEXT DEFAULT 'sent' CHECK(status IN ('sent','failed','skipped')),
    sent_at     TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Agent config (runtime settings)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_config (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TEXT DEFAULT (datetime('now'))
);

-- Default config values
INSERT OR IGNORE INTO agent_config (key, value) VALUES
    ('poll_interval_seconds',   '300'),        -- 5 minutes
    ('sound_on_complete',       'true'),
    ('slack_notify',            'true'),
    ('dry_run_default',         'true'),
    ('execution_timeout_sec',   '600'),        -- 10 minutes
    ('agent_version',           '1.0.0'),
    ('manifest_repo',           ''),           -- set during install
    ('manifest_path',           'manifest.yaml'),
    ('jira_project_key',        ''),
    ('jira_assignee_identity',  ''),
    ('allowed_work_dirs',       '~/projects'),
    ('plan_token_endpoint',     ''),           -- set to enable prompt injection prevention
    ('plan_token_api_key',      ''),
    ('ai_provider',             'claude-code'),-- primary AI provider (claude-code | anthropic | openai)
    ('ai_provider_fallback',    ''),           -- comma-separated fallback providers
    ('ai_fallback_on_error',    'true'),       -- fall back on any error, not just token exhaustion
    ('anthropic_model',         ''),           -- override Anthropic model (default: claude-sonnet-4-20250514)
    ('openai_model',            ''),           -- override OpenAI model (default: gpt-4o)
    ('openai_api_base',         '');

-- ------------------------------------------------------------
-- Execution snapshots (rollback support)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS snapshots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     INTEGER NOT NULL REFERENCES tasks(id),
    repo_path   TEXT NOT NULL,
    git_sha     TEXT,                          -- HEAD sha before execution
    diff_patch  TEXT,                          -- git diff output (for reference)
    created_at  TEXT DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- Indexes
-- ------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_tickets_priority    ON tickets(priority_rank);
CREATE INDEX IF NOT EXISTS idx_tasks_status        ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_jira_key      ON tasks(jira_key);
CREATE INDEX IF NOT EXISTS idx_backlog_status      ON backlog(status);
CREATE INDEX IF NOT EXISTS idx_packages_type       ON installed_packages(type);
