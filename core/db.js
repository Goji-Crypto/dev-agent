'use strict';

/**
 * core/db.js
 * Opens (or creates) the SQLite database, runs migrations,
 * and exports a ready-to-use better-sqlite3 instance.
 */

const path    = require('path');
const fs      = require('fs');
const Database = require('better-sqlite3');

const DB_DIR  = path.join(__dirname, '../data');
const DB_PATH = path.join(DB_DIR, 'agent.db');
const SCHEMA  = path.join(__dirname, 'schema.sql');

let _db = null;

function getDb() {
  if (_db) return _db;

  fs.mkdirSync(DB_DIR, { recursive: true, mode: 0o700 });

  _db = new Database(DB_PATH, { verbose: null });

  // Performance pragmas
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  _db.pragma('synchronous = NORMAL');

  // Run schema (idempotent — all CREATE IF NOT EXISTS)
  const schema = fs.readFileSync(SCHEMA, 'utf8');
  _db.exec(schema);

  // Migrations
  runMigrations(_db);

  return _db;
}

/**
 * Convenience: get a config value from agent_config table.
 */
function getConfig(key, fallback = null) {
  const db  = getDb();
  const row = db.prepare('SELECT value FROM agent_config WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

/**
 * Convenience: set a config value.
 */
function setConfig(key, value) {
  getDb().prepare(`
    INSERT INTO agent_config (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value));
}

// ----------------------------------------------------------------
// Migrations — evolve existing DBs without data loss
// ----------------------------------------------------------------

function runMigrations(db) {
  // v2: expand tasks.status to include completed_with_concerns / blocked / needs_context
  // Uses PRAGMA legacy_alter_table=ON to prevent SQLite from rewriting FK references in
  // task_labels and snapshots when we rename the old tasks table.
  const tasksRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'").get();
  if (tasksRow && !tasksRow.sql.includes('blocked')) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      PRAGMA legacy_alter_table = ON;
      BEGIN;
      ALTER TABLE tasks RENAME TO _tasks_pre_v2;
      CREATE TABLE tasks (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        jira_key        TEXT NOT NULL,
        title           TEXT NOT NULL,
        execution_plan  TEXT,
        status          TEXT DEFAULT 'planned'
                            CHECK(status IN (
                                'planned','selected','executing',
                                'completed','completed_with_concerns',
                                'blocked','needs_context',
                                'verified','failed','deferred','backlog'
                            )),
        source          TEXT DEFAULT 'jira' CHECK(source IN ('jira','discovered')),
        parent_task_id  INTEGER REFERENCES tasks(id),
        dry_run_output  TEXT,
        execution_log   TEXT,
        git_diff_ref    TEXT,
        token_cost      INTEGER DEFAULT 0,
        execution_detail TEXT,
        started_at      TEXT,
        completed_at    TEXT,
        created_at      TEXT DEFAULT (datetime('now')),
        updated_at      TEXT DEFAULT (datetime('now'))
      );
      INSERT INTO tasks
        SELECT id, jira_key, title, execution_plan, status, source, parent_task_id,
               dry_run_output, execution_log, git_diff_ref, token_cost,
               NULL, started_at, completed_at, created_at, updated_at
        FROM _tasks_pre_v2;
      DROP TABLE _tasks_pre_v2;
      COMMIT;
      PRAGMA legacy_alter_table = OFF;
      PRAGMA foreign_keys = ON;
    `);
    console.log('\x1b[36m[db]\x1b[0m Migrated tasks table → v2 (extended status values).');
  }

  // v2 hotfix: repair task_labels and snapshots whose FK was rewritten to _tasks_pre_v2
  // by a v2 migration that ran without PRAGMA legacy_alter_table = ON.
  for (const tbl of ['task_labels', 'snapshots']) {
    const r = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(tbl);
    if (r && r.sql.includes('_tasks_pre_v2')) {
      if (tbl === 'task_labels') {
        db.exec(`
          PRAGMA foreign_keys = OFF;
          BEGIN;
          CREATE TABLE task_labels_new (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id     INTEGER NOT NULL REFERENCES tasks(id),
            jira_key    TEXT NOT NULL,
            label       TEXT NOT NULL,
            applied_at  TEXT DEFAULT (datetime('now')),
            applied_by  TEXT DEFAULT 'agent'
          );
          INSERT INTO task_labels_new SELECT * FROM task_labels;
          DROP TABLE task_labels;
          ALTER TABLE task_labels_new RENAME TO task_labels;
          COMMIT;
          PRAGMA foreign_keys = ON;
        `);
      } else {
        db.exec(`
          PRAGMA foreign_keys = OFF;
          BEGIN;
          CREATE TABLE snapshots_new (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id     INTEGER NOT NULL REFERENCES tasks(id),
            repo_path   TEXT NOT NULL,
            git_sha     TEXT,
            diff_patch  TEXT,
            created_at  TEXT DEFAULT (datetime('now'))
          );
          INSERT INTO snapshots_new SELECT * FROM snapshots;
          DROP TABLE snapshots;
          ALTER TABLE snapshots_new RENAME TO snapshots;
          COMMIT;
          PRAGMA foreign_keys = ON;
        `);
      }
      console.log(`\x1b[36m[db]\x1b[0m Repaired FK in ${tbl} → tasks.`);
    }
  }
}

module.exports = { getDb, getConfig, setConfig, DB_PATH };
