'use strict';

/**
 * core/providers/base.js
 * Base class for AI execution providers.
 * Each provider must implement run() which takes a prompt and returns
 * { output, tokenUsage } in a normalised format.
 */

class BaseProvider {
  constructor(name, opts = {}) {
    this.name = name;
    this.timeoutMs = opts.timeoutMs || 600_000;
    this.workDir = opts.workDir || process.env.HOME;
  }

  /**
   * Execute a prompt and return results.
   * @param {string} prompt   - Full execution prompt
   * @param {number} taskId   - Internal task ID (for logging)
   * @returns {Promise<{output: string, tokenUsage: object|null}>}
   *   tokenUsage: { input_tokens, output_tokens, total_cost_usd, num_turns }
   */
  async run(prompt, taskId) {
    throw new Error(`Provider "${this.name}" has not implemented run()`);
  }

  /**
   * Check whether this provider is available (credentials present, binary found, etc.).
   * @returns {{ available: boolean, reason?: string }}
   */
  check() {
    return { available: false, reason: 'Not implemented' };
  }

  /** Human-readable label for logs */
  get label() {
    return `[${this.name}]`;
  }
}

module.exports = { BaseProvider };
