'use strict';

/**
 * core/providers/claude-code.js
 * Provider that spawns the Claude Code CLI (`claude --print`).
 * This is the original execution backend — extracted from executor.js.
 */

const { spawn, execSync } = require('child_process');
const { BaseProvider } = require('./base');

class ClaudeCodeProvider extends BaseProvider {
  constructor(opts = {}) {
    super('claude-code', opts);
  }

  check() {
    try {
      execSync('which claude', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
      return { available: true };
    } catch {
      return { available: false, reason: 'claude CLI not found in PATH' };
    }
  }

  run(prompt, taskId) {
    return new Promise((resolve, reject) => {
      let output = '';
      let buffer = '';
      let tokenUsage = null;

      console.log(`\n\x1b[36m${this.label}\x1b[0m Starting Claude Code CLI...\n`);

      const proc = spawn('claude', [
        '--print',
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--verbose',
        prompt,
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });

      const timeout = setTimeout(() => {
        proc.kill('SIGTERM');
        reject(new Error(`Execution timeout after ${this.timeoutMs / 1000}s`));
      }, this.timeoutMs);

      proc.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);

            if (msg.type === 'assistant') {
              const content = msg.message?.content;
              if (Array.isArray(content)) {
                for (const block of content) {
                  if (block.type === 'text' && block.text) {
                    output += block.text;
                    process.stdout.write(block.text);
                  }
                }
              }
            } else if (msg.type === 'result') {
              tokenUsage = {
                input_tokens:   msg.usage?.input_tokens  || 0,
                output_tokens:  msg.usage?.output_tokens || 0,
                total_cost_usd: msg.total_cost_usd || msg.cost_usd || 0,
                num_turns:      msg.num_turns || 0,
              };
            }
          } catch {
            output += line + '\n';
            process.stdout.write(line + '\n');
          }
        }
      });

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        output += `[stderr] ${text}`;
        process.stderr.write('\x1b[33m' + text + '\x1b[0m');
      });

      proc.on('close', (code) => {
        clearTimeout(timeout);

        if (buffer.trim()) {
          try {
            const msg = JSON.parse(buffer);
            if (msg.type === 'result') {
              tokenUsage = {
                input_tokens:   msg.usage?.input_tokens  || 0,
                output_tokens:  msg.usage?.output_tokens || 0,
                total_cost_usd: msg.total_cost_usd || msg.cost_usd || 0,
                num_turns:      msg.num_turns || 0,
              };
            }
          } catch {
            output += buffer;
          }
        }

        if (tokenUsage) {
          const total = tokenUsage.input_tokens + tokenUsage.output_tokens;
          const fmt = n => n.toLocaleString('en-US');
          console.log(`\n\x1b[36m[tokens]\x1b[0m ${fmt(tokenUsage.input_tokens)} in + ${fmt(tokenUsage.output_tokens)} out = ${fmt(total)} total (est. $${tokenUsage.total_cost_usd.toFixed(4)})`);
        }

        if (code === 0) resolve({ output, tokenUsage });
        else {
          const combined = output + (buffer || '');
          const isExhausted = /token|rate.?limit|quota|overloaded|capacity|billing|credit.?balance/i.test(combined);
          const isLowBalance = /credit.?balance|insufficient|billing/i.test(combined);
          reject(Object.assign(
            new Error(`Claude Code CLI exited with code ${code}`),
            isExhausted ? { isTokenExhausted: true, isLowBalance } : {}
          ));
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }
}

module.exports = { ClaudeCodeProvider };
