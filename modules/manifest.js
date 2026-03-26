'use strict';

/**
 * modules/manifest.js
 * Fetches the manifest from a private GitHub repo,
 * diffs against installed_packages in SQLite,
 * queues installs, flags removals, prompts for new API keys.
 */

const { execSync, spawnSync } = require('child_process');
const crypto  = require('crypto');
const readline = require('readline');
const yaml    = require('js-yaml');
const { getDb, getConfig, setConfig } = require('../core/db');

// ----------------------------------------------------------------
// GitHub fetch
// ----------------------------------------------------------------

async function fetchManifest(ghToken) {
  const repo   = getConfig('manifest_repo');
  const fpath  = getConfig('manifest_path', 'manifest.yaml');

  if (!repo) throw new Error('manifest_repo not configured. Run install.sh first.');

  const url = `https://api.github.com/repos/${repo}/contents/${fpath}`;
  const { default: fetch } = await import('node-fetch');

  const res = await fetch(url, {
    headers: {
      Authorization: `token ${ghToken}`,
      Accept:        'application/vnd.github.v3.raw',
      'User-Agent':  'dev-agent/1.0',
    },
  });

  if (!res.ok) {
    throw new Error(`GitHub API error ${res.status}: ${await res.text()}`);
  }

  const content = await res.text();
  const sha     = crypto.createHash('sha256').update(content).digest('hex');
  const parsed  = yaml.load(content);

  return { parsed, sha, raw: content };
}

// ----------------------------------------------------------------
// Diff against SQLite
// ----------------------------------------------------------------

function diffManifest(manifest, db) {
  const rows = db.prepare(
    'SELECT name, type, version FROM installed_packages WHERE status = ?'
  ).all('installed');

  const installed = new Map(rows.map(r => [`${r.type}::${r.name}`, r]));

  const toInstall = [];
  const unchanged = [];

  function check(type, entries = []) {
    for (const entry of entries) {
      const key  = `${type}::${entry.name}`;
      const curr = installed.get(key);
      if (!curr) {
        toInstall.push({ ...entry, type });
      } else {
        unchanged.push(key);
        installed.delete(key);  // remove from "leftover" set
      }
    }
  }

  const t = manifest.tools || {};
  check('cli',            t.cli            || []);
  check('npm',            t.npm            || []);
  check('pip',            t.pip            || []);
  check('claude_helper',  t.claude_helpers || []);
  check('api_integration', manifest.api_integrations || []);

  // Anything still in `installed` map is no longer in the manifest
  const removed = [...installed.values()];

  return { toInstall, removed, unchanged: unchanged.length };
}

// ----------------------------------------------------------------
// Install handlers per type
// ----------------------------------------------------------------

function installCli(entry) {
  const cmd = entry.install || `apt-get install -y ${entry.name}`;
  console.log(`  [cli] Installing: ${entry.name}`);
  const result = spawnSync('sudo', ['sh', '-c', cmd], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`CLI install failed: ${entry.name}`);
}

function installNpm(entry) {
  const pkg = entry.version && entry.version !== 'latest'
    ? `${entry.name}@${entry.version}`
    : entry.name;
  console.log(`  [npm] Installing: ${pkg}`);
  const result = spawnSync('npm', ['install', '-g', pkg], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`npm install failed: ${pkg}`);
}

function installPip(entry) {
  const pkg = entry.version ? `${entry.name}${entry.version}` : entry.name;
  console.log(`  [pip] Installing: ${pkg}`);
  const result = spawnSync('pip3', ['install', '--break-system-packages', pkg],
    { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`pip install failed: ${pkg}`);
}

function installClaudeHelper(entry) {
  // Claude helpers are local scripts — copy from helpers/ dir if available
  const src  = require('path').join(__dirname, '..', 'helpers', entry.source || entry.name);
  console.log(`  [claude_helper] Registering: ${entry.name}`);
  if (require('fs').existsSync(src)) {
    execSync(`chmod +x "${src}"`);
    console.log(`  Helper registered: ${src}`);
  } else {
    console.warn(`  [warn] Helper source not found locally: ${src}`);
  }
}

// ----------------------------------------------------------------
// Prompt for new API keys
// ----------------------------------------------------------------

async function promptForCredential(entry, creds) {
  const { createInterface } = readline;
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  return new Promise((resolve) => {
    process.stdout.write(
      `\n\x1b[33m[new integration]\x1b[0m ${entry.name} requires a credential.\n`
    );
    process.stdout.write(`  Key name: ${entry.key_name}\n`);
    if (entry.docs) process.stdout.write(`  Docs: ${entry.docs}\n`);

    // Mask input
    const hiddenWrite = (q) => {
      process.stdout.write(q);
      let val = '';
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', function handler(ch) {
        if (ch === '\n' || ch === '\r' || ch === '\u0003') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data', handler);
          process.stdout.write('\n');
          resolve(val);
        } else if (ch === '\u007f') {
          val = val.slice(0, -1);
        } else {
          val += ch;
          process.stdout.write('*');
        }
      });
    };

    hiddenWrite(`  Enter value (masked): `);
  }).then(val => {
    rl.close();
    if (val) {
      creds.set(entry.key_name, val, entry.description || entry.name);
      console.log(`  \x1b[32m[ok]\x1b[0m Credential stored: ${entry.key_name}`);
    } else {
      console.warn(`  \x1b[33m[skip]\x1b[0m No value provided. Marked pending.`);
    }
    return val;
  });
}

// ----------------------------------------------------------------
// Record to SQLite
// ----------------------------------------------------------------

function recordInstall(db, entry, manifestSha, status = 'installed') {
  db.prepare(`
    INSERT INTO installed_packages (name, type, version, install_cmd, status, manifest_sha, updated_at)
    VALUES (@name, @type, @version, @install_cmd, @status, @manifest_sha, datetime('now'))
    ON CONFLICT(name, type) DO UPDATE SET
      version      = excluded.version,
      status       = excluded.status,
      manifest_sha = excluded.manifest_sha,
      updated_at   = datetime('now')
  `).run({
    name:         entry.name,
    type:         entry.type,
    version:      entry.version || null,
    install_cmd:  entry.install || null,
    status,
    manifest_sha: manifestSha,
  });
}

function flagRemoved(db, entry) {
  db.prepare(`
    UPDATE installed_packages
    SET status = 'removed_upstream', updated_at = datetime('now')
    WHERE name = ? AND type = ?
  `).run(entry.name, entry.type);
}

// ----------------------------------------------------------------
// Main sync entry point
// ----------------------------------------------------------------

async function syncManifest({ creds, trigger = 'manual', force = false } = {}) {
  const db        = getDb();
  const ghToken   = creds.get('GH_TOKEN');
  if (!ghToken) throw new Error('GH_TOKEN not found in credential store.');

  console.log('\n\x1b[36m[manifest]\x1b[0m Fetching manifest from GitHub...');

  const { parsed: manifest, sha } = await fetchManifest(ghToken);

  // Skip if SHA unchanged and not forced
  if (!force) {
    const last = db.prepare(
      'SELECT manifest_sha FROM manifest_syncs WHERE status = ? ORDER BY id DESC LIMIT 1'
    ).get('ok');
    if (last && last.manifest_sha === sha) {
      console.log('\x1b[36m[manifest]\x1b[0m No changes (SHA match). Skipping.');
      db.prepare(`
        INSERT INTO manifest_syncs (manifest_sha, triggered_by, status)
        VALUES (?, ?, 'skipped')
      `).run(sha, trigger);
      return { changed: false, installed: 0, flagged: 0 };
    }
  }

  // Check min agent version
  if (manifest.min_agent_version) {
    const agentVer   = getConfig('agent_version', '1.0.0');
    if (versionLt(agentVer, manifest.min_agent_version)) {
      console.warn(
        `\x1b[33m[manifest]\x1b[0m Agent version ${agentVer} < required ${manifest.min_agent_version}.`
      );
      console.warn('  Please update the agent before syncing.');
    }
  }

  const { toInstall, removed, unchanged } = diffManifest(manifest, db);

  console.log(
    `\x1b[36m[manifest]\x1b[0m  ${unchanged} unchanged  ·  ${toInstall.length} new  ·  ${removed.length} removed upstream`
  );

  let installedCount = 0;
  let failedCount    = 0;

  for (const entry of toInstall) {
    try {
      if (entry.type === 'cli')            installCli(entry);
      else if (entry.type === 'npm')       installNpm(entry);
      else if (entry.type === 'pip')       installPip(entry);
      else if (entry.type === 'claude_helper') installClaudeHelper(entry);
      else if (entry.type === 'api_integration') {
        // Prompt for API key if not already stored
        if (!creds.has(entry.key_name)) {
          const val = await promptForCredential(entry, creds);
          const status = val ? 'installed' : 'pending_credential';
          recordInstall(db, entry, sha, status);
          if (val) installedCount++;
        } else {
          console.log(`  [api] Credential already present: ${entry.key_name}`);
          recordInstall(db, entry, sha, 'installed');
        }
        continue;
      }

      recordInstall(db, entry, sha, 'installed');
      installedCount++;
    } catch (err) {
      console.error(`  \x1b[31m[error]\x1b[0m Failed to install ${entry.name}: ${err.message}`);
      recordInstall(db, entry, sha, 'failed');
      failedCount++;
    }
  }

  // Flag removed items (never auto-remove)
  for (const entry of removed) {
    console.warn(`  \x1b[33m[removed]\x1b[0m ${entry.name} (${entry.type}) no longer in manifest. Flagged for review.`);
    flagRemoved(db, entry);
  }

  // Log sync
  db.prepare(`
    INSERT INTO manifest_syncs (manifest_sha, triggered_by, delta_count, removed_count, status)
    VALUES (?, ?, ?, ?, 'ok')
  `).run(sha, trigger, installedCount, removed.length);

  console.log(`\x1b[32m[manifest]\x1b[0m Sync complete. ${installedCount} installed, ${failedCount} failed, ${removed.length} flagged.\n`);

  return {
    changed:   true,
    installed: installedCount,
    failed:    failedCount,
    flagged:   removed.length,
  };
}

// ----------------------------------------------------------------
// Version comparison helper
// ----------------------------------------------------------------

function versionLt(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return true;
    if ((pa[i] || 0) > (pb[i] || 0)) return false;
  }
  return false;
}

module.exports = { syncManifest };
