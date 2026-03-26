'use strict';

/**
 * core/providers/anthropic.js
 * Provider that calls the Anthropic Messages API directly.
 * Implements a tool-use loop with file read/write/shell so it can
 * actually execute plans, not just generate text.
 */

const { execSync, spawnSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const { BaseProvider } = require('./base');

const API_BASE = 'https://api.anthropic.com/v1';
const DEFAULT_MODEL = 'claude-sonnet-4-20250514';

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read the contents of a file at the given path.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute file path to read' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file, creating directories as needed. Overwrites existing file.',
    input_schema: {
      type: 'object',
      properties: {
        path:    { type: 'string', description: 'Absolute file path to write' },
        content: { type: 'string', description: 'File content to write' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a shell command and return stdout/stderr. Use for git, npm, tests, etc.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd:     { type: 'string', description: 'Working directory (optional)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'list_directory',
    description: 'List files and directories at the given path.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute directory path to list' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_files',
    description: 'Search for a pattern in files using ripgrep.',
    input_schema: {
      type: 'object',
      properties: {
        pattern:   { type: 'string', description: 'Regex pattern to search for' },
        path:      { type: 'string', description: 'Directory to search in' },
        file_glob: { type: 'string', description: 'File glob filter (e.g. "*.js")' },
      },
      required: ['pattern', 'path'],
    },
  },
];

function executeTool(name, input, allowedDirs) {
  const resolve = (p) => p.replace(/^~/, process.env.HOME);

  function assertAllowed(filePath) {
    const resolved = path.resolve(resolve(filePath));
    const dirs = allowedDirs.split(',').map(d => path.resolve(resolve(d.trim())));
    if (!dirs.some(d => resolved.startsWith(d))) {
      throw new Error(`Path "${resolved}" is outside allowed work dirs: ${allowedDirs}`);
    }
  }

  try {
    switch (name) {
      case 'read_file': {
        assertAllowed(input.path);
        const content = fs.readFileSync(resolve(input.path), 'utf8');
        return content.length > 50_000
          ? content.slice(0, 50_000) + '\n\n[... truncated at 50k chars ...]'
          : content;
      }

      case 'write_file': {
        assertAllowed(input.path);
        const filePath = resolve(input.path);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, input.content);
        return `Written ${input.content.length} bytes to ${input.path}`;
      }

      case 'run_command': {
        const cwd = input.cwd ? resolve(input.cwd) : resolve(allowedDirs.split(',')[0].trim());
        const result = spawnSync('bash', ['-c', input.command], {
          cwd,
          encoding: 'utf8',
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
        });
        let out = '';
        if (result.stdout) out += result.stdout;
        if (result.stderr) out += (out ? '\n' : '') + result.stderr;
        if (result.status !== 0) out += `\n[exit code: ${result.status}]`;
        return out || '(no output)';
      }

      case 'list_directory': {
        assertAllowed(input.path);
        const entries = fs.readdirSync(resolve(input.path), { withFileTypes: true });
        return entries.map(e => `${e.isDirectory() ? 'd' : 'f'} ${e.name}`).join('\n');
      }

      case 'search_files': {
        assertAllowed(input.path);
        const args = ['--max-count=50', '--line-number'];
        if (input.file_glob) args.push('--glob', input.file_glob);
        args.push(input.pattern, resolve(input.path));
        const result = spawnSync('rg', args, { encoding: 'utf8', timeout: 30_000 });
        return result.stdout || result.stderr || '(no matches)';
      }

      default:
        return `Unknown tool: ${name}`;
    }
  } catch (err) {
    return `Error: ${err.message}`;
  }
}

class AnthropicProvider extends BaseProvider {
  constructor(opts = {}) {
    super('anthropic', opts);
    this.apiKey = opts.apiKey || null;
    this.model = opts.model || DEFAULT_MODEL;
    this.allowedDirs = opts.allowedDirs || '~/projects';
    this.maxTurns = opts.maxTurns || 50;
  }

  check() {
    if (!this.apiKey) {
      return { available: false, reason: 'ANTHROPIC_API_KEY not configured' };
    }
    return { available: true };
  }

  async run(prompt, taskId) {
    const { check } = this;
    if (!this.apiKey) {
      throw new Error('Anthropic API key not configured. Run: node agent.js --set anthropic-key <key>');
    }

    const { default: fetch } = await import('node-fetch');

    console.log(`\n\x1b[36m${this.label}\x1b[0m Starting Anthropic API (${this.model})...\n`);

    let messages = [{ role: 'user', content: prompt }];
    let totalInput = 0;
    let totalOutput = 0;
    let output = '';
    let turns = 0;

    while (turns < this.maxTurns) {
      turns++;

      const body = {
        model: this.model,
        max_tokens: 8192,
        tools: TOOLS,
        messages,
      };

      const res = await fetch(`${API_BASE}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type':      'application/json',
          'x-api-key':         this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errBody = await res.text();
        const isRateLimit = res.status === 429 || errBody.includes('rate_limit') || errBody.includes('overloaded');
        const isQuota = errBody.includes('insufficient') || errBody.includes('credit');
        if (isRateLimit || isQuota) {
          const retryHeader = res.headers.get('retry-after');
          const retryMatch = errBody.match(/try again in (\d+(?:\.\d+)?)/i);
          const retryAfterSec = retryHeader ? parseInt(retryHeader, 10)
            : retryMatch ? Math.ceil(parseFloat(retryMatch[1])) : null;
          throw Object.assign(
            new Error(`Anthropic API rate limited: ${res.status} ${errBody.slice(0, 200)}`),
            { isTokenExhausted: true, retryAfterSec, isLowBalance: isQuota }
          );
        }
        throw new Error(`Anthropic API error: ${res.status} ${errBody.slice(0, 300)}`);
      }

      const data = await res.json();

      totalInput  += data.usage?.input_tokens  || 0;
      totalOutput += data.usage?.output_tokens || 0;

      // Collect text blocks and tool_use blocks
      const textParts = [];
      const toolCalls = [];

      for (const block of data.content || []) {
        if (block.type === 'text') {
          textParts.push(block.text);
          output += block.text;
          process.stdout.write(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push(block);
        }
      }

      // If stop_reason is 'end_turn' with no tool calls, we're done
      if (data.stop_reason === 'end_turn' && toolCalls.length === 0) {
        break;
      }

      // Process tool calls
      if (toolCalls.length === 0) break;

      messages.push({ role: 'assistant', content: data.content });

      const toolResults = [];
      for (const call of toolCalls) {
        console.log(`\x1b[90m  [tool] ${call.name}(${JSON.stringify(call.input).slice(0, 100)})\x1b[0m`);
        const result = executeTool(call.name, call.input, this.allowedDirs);
        toolResults.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: result,
        });
      }

      messages.push({ role: 'user', content: toolResults });
    }

    const tokenUsage = {
      input_tokens:   totalInput,
      output_tokens:  totalOutput,
      total_cost_usd: this._estimateCost(totalInput, totalOutput),
      num_turns:      turns,
    };

    const fmt = n => n.toLocaleString('en-US');
    const total = totalInput + totalOutput;
    console.log(`\n\x1b[36m[tokens]\x1b[0m ${fmt(totalInput)} in + ${fmt(totalOutput)} out = ${fmt(total)} total (est. $${tokenUsage.total_cost_usd.toFixed(4)}) [${turns} turns]`);

    return { output, tokenUsage };
  }

  _estimateCost(inputTokens, outputTokens) {
    // Pricing as of 2025 (Claude Sonnet): $3/$15 per 1M tokens
    const rates = {
      'claude-sonnet-4-20250514':    { input: 3.0,  output: 15.0 },
      'claude-opus-4-20250514':      { input: 15.0, output: 75.0 },
      'claude-3-5-haiku-20241022':   { input: 1.0,  output: 5.0  },
    };
    const r = rates[this.model] || { input: 3.0, output: 15.0 };
    return (inputTokens * r.input + outputTokens * r.output) / 1_000_000;
  }
}

module.exports = { AnthropicProvider };
