'use strict';

/**
 * core/creds.js
 * Encrypted credential store backed by SQLite.
 * Uses AES-256-GCM. Master key is derived from a passphrase
 * via PBKDF2 and stored nowhere — must be supplied at runtime
 * (env var AGENT_MASTER_KEY or prompted on first run).
 */

const crypto = require('crypto');

const ALGORITHM  = 'aes-256-gcm';
const KEY_LEN    = 32;   // 256 bits
const PBKDF2_IT  = 200_000;
const PBKDF2_DIG = 'sha256';
const SALT_FILE  = require('path').join(__dirname, '../config/.salt');

// ----------------------------------------------------------------
// Key derivation
// ----------------------------------------------------------------

function loadOrCreateSalt() {
  const fs = require('fs');
  if (fs.existsSync(SALT_FILE)) {
    return fs.readFileSync(SALT_FILE);
  }
  const salt = crypto.randomBytes(32);
  fs.mkdirSync(require('path').dirname(SALT_FILE), { recursive: true });
  fs.writeFileSync(SALT_FILE, salt, { mode: 0o600 });
  return salt;
}

function deriveKey(passphrase) {
  const salt = loadOrCreateSalt();
  return crypto.pbkdf2Sync(passphrase, salt, PBKDF2_IT, KEY_LEN, PBKDF2_DIG);
}

// ----------------------------------------------------------------
// Encrypt / Decrypt
// ----------------------------------------------------------------

function encrypt(plaintext, key) {
  const iv         = crypto.randomBytes(12);          // 96-bit nonce for GCM
  const cipher     = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted  = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();
  return {
    encrypted_val: encrypted.toString('base64'),
    iv:            iv.toString('base64'),
    tag:           tag.toString('base64'),
  };
}

function decrypt(encrypted_val, iv, tag, key) {
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encrypted_val, 'base64')),
    decipher.final()
  ]);
  return decrypted.toString('utf8');
}

// ----------------------------------------------------------------
// CredStore class
// ----------------------------------------------------------------

class CredStore {
  constructor(db, passphrase) {
    this.db  = db;
    this.key = deriveKey(passphrase);
  }

  /**
   * Store or update a credential.
   * @param {string} name        - e.g. 'JIRA_API_TOKEN'
   * @param {string} value       - plaintext secret
   * @param {string} description - human label
   */
  set(name, value, description = '') {
    const { encrypted_val, iv, tag } = encrypt(value, this.key);
    this.db.prepare(`
      INSERT INTO credentials (name, encrypted_val, iv, tag, description, last_rotated)
      VALUES (@name, @encrypted_val, @iv, @tag, @description, datetime('now'))
      ON CONFLICT(name) DO UPDATE SET
        encrypted_val = excluded.encrypted_val,
        iv            = excluded.iv,
        tag           = excluded.tag,
        description   = excluded.description,
        last_rotated  = datetime('now')
    `).run({ name, encrypted_val, iv, tag, description });
  }

  /**
   * Retrieve a plaintext credential.
   * Returns null if not found.
   */
  get(name) {
    const row = this.db.prepare(
      'SELECT encrypted_val, iv, tag FROM credentials WHERE name = ?'
    ).get(name);
    if (!row) return null;
    try {
      return decrypt(row.encrypted_val, row.iv, row.tag, this.key);
    } catch {
      throw new Error(`Failed to decrypt credential "${name}". Wrong master key?`);
    }
  }

  /**
   * List all credential names (never values).
   */
  list() {
    return this.db.prepare(
      'SELECT name, description, last_rotated FROM credentials ORDER BY name'
    ).all();
  }

  /**
   * Delete a credential.
   */
  delete(name) {
    this.db.prepare('DELETE FROM credentials WHERE name = ?').run(name);
  }

  /**
   * Check if a credential exists.
   */
  has(name) {
    const row = this.db.prepare(
      'SELECT 1 FROM credentials WHERE name = ? LIMIT 1'
    ).get(name);
    return !!row;
  }

  /**
   * Flag stale credentials (older than maxAgeDays).
   */
  listStale(maxAgeDays = 90) {
    return this.db.prepare(`
      SELECT name, last_rotated
      FROM credentials
      WHERE julianday('now') - julianday(last_rotated) > ?
    `).all(maxAgeDays);
  }

  /**
   * Export all creds as encrypted objects for migration.
   * Returns array of { name, encrypted_val, iv, tag, description }
   * — values stay encrypted, keys travel with them.
   */
  exportEncrypted() {
    return this.db.prepare(
      'SELECT name, encrypted_val, iv, tag, description FROM credentials'
    ).all();
  }

  /**
   * Re-encrypt all credentials under a new passphrase.
   * Used during migration to a new secret store.
   */
  rekey(newPassphrase) {
    const newKey = deriveKey(newPassphrase);
    const rows   = this.db.prepare(
      'SELECT name, encrypted_val, iv, tag FROM credentials'
    ).all();

    const update = this.db.prepare(`
      UPDATE credentials
      SET encrypted_val = @encrypted_val,
          iv            = @iv,
          tag           = @tag,
          last_rotated  = datetime('now')
      WHERE name = @name
    `);

    const rekey = this.db.transaction(() => {
      for (const row of rows) {
        const plain   = decrypt(row.encrypted_val, row.iv, row.tag, this.key);
        const fresh   = encrypt(plain, newKey);
        update.run({ name: row.name, ...fresh });
      }
    });

    rekey();
    this.key = newKey;
  }
}

module.exports = { CredStore };
