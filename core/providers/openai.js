'use strict';

/**
 * core/providers/openai.js
 * Provider that calls the OpenAI Chat Completions API with function calling.
 * Implements the same tool-use loop as the Anthropic provider so it can
 * read/write files and run commands autonomously.
 */

const { spawnSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const { BaseProvider } = require('./base');

const API_BASE = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o';

const FUNCTIONS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read the contents of a file at the given path.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path to read' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write content to a file, creating directories as needed.',
      parameters: {
        type: 'object',
        properties: {
          path:    { type: 'string', description: 'Absolute file path to write' },
          content: { type: 'string', description: 'File content to write' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command and return stdout/stderr.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          cwd:     { type: 'string', description: 'Working directory (optional)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and directories at the given path.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute directory path to list' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search for a pattern in files using ripgrep.',
      parameters: {
        type: 'object',
        properties: {
          pattern:   { type: 'string', description: 'Regex pattern to search for' },
          path:      { type: 'string', description: 'Directory to search in' },
          file_glob: { type: 'string', description: 'File glob filter (e.g. "*.js")' },
        },
        required: ['pattern', 'path'],
      },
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

class OpenAIProvider extends BaseProvider {
  constructor(opts = {}) {
    super('openai', opts);
    this.apiKey = opts.apiKey || null;
    this.model = opts.model || DEFAULT_MODEL;
    this.allowedDirs = opts.allowedDirs || '~/projects';
    this.maxTurns = opts.maxTurns || 50;
    this.apiBase = opts.apiBase || API_BASE;
  }

  check() {
    if (!this.apiKey) {
      return { available: false, reason: 'OPENAI_API_KEY not configured' };
    }
    return { available: true };
  }

  async run(prompt, taskId) {
    if (!this.apiKey) {
      throw new Error('OpenAI API key not configured. Run: node agent.js --set openai-key <key>');
    }

    const { default: fetch } = await import('node-fetch');

    console.log(`\n\x1b[36m${this.label}\x1b[0m Starting OpenAI API (${this.model})...\n`);

    const systemMsg = 'You are an autonomous developer agent. You have tools to read files, write files, run commands, list directories, and search. Use these tools to complete the task. Work methodically through the plan.';

    let messages = [
      { role: 'system', content: systemMsg },
      { role: 'user', content: prompt },
    ];

    let totalTokens = { prompt: 0, completion: 0 };
    let output = '';
    let turns = 0;

    while (turns < this.maxTurns) {
      turns++;

      const body = {
        model: this.model,
        messages,
        tools: FUNCTIONS,
        tool_choice: 'auto',
      };

      const res = await fetch(`${this.apiBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errBody = await res.text();
        const isRateLimit = res.status === 429 || errBody.includes('rate_limit');
        const isQuota = errBody.includes('insufficient_quota') || errBody.includes('billing');
        if (isRateLimit || isQuota) {
          const retryMatch = errBody.match(/try again in (\d+(?:\.\d+)?)/i);
          const retryAfterSec = retryMatch ? Math.ceil(parseFloat(retryMatch[1])) : null;
          throw Object.assign(
            new Error(`OpenAI API rate limited: ${res.status} ${errBody.slice(0, 200)}`),
            { isTokenExhausted: true, retryAfterSec, isLowBalance: isQuota }
          );
        }
        throw new Error(`OpenAI API error: ${res.status} ${errBody.slice(0, 300)}`);
      }

      const data = await res.json();

      totalTokens.prompt     += data.usage?.prompt_tokens     || 0;
      totalTokens.completion += data.usage?.completion_tokens || 0;

      const choice = data.choices?.[0];
      if (!choice) break;

      const msg = choice.message;

      if (msg.content) {
        output += msg.content;
        process.stdout.write(msg.content);
      }

      if (choice.finish_reason === 'stop' || !msg.tool_calls?.length) {
        break;
      }

      messages.push(msg);

      for (const call of msg.tool_calls) {
        let input;
        try {
          input = JSON.parse(call.function.arguments);
        } catch {
          input = {};
        }

        console.log(`\x1b[90m  [tool] ${call.function.name}(${JSON.stringify(input).slice(0, 100)})\x1b[0m`);
        const result = executeTool(call.function.name, input, this.allowedDirs);

        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: result,
        });
      }
    }

    const tokenUsage = {
      input_tokens:   totalTokens.prompt,
      output_tokens:  totalTokens.completion,
      total_cost_usd: this._estimateCost(totalTokens.prompt, totalTokens.completion),
      num_turns:      turns,
    };

    const fmt = n => n.toLocaleString('en-US');
    const total = totalTokens.prompt + totalTokens.completion;
    console.log(`\n\x1b[36m[tokens]\x1b[0m ${fmt(totalTokens.prompt)} in + ${fmt(totalTokens.completion)} out = ${fmt(total)} total (est. $${tokenUsage.total_cost_usd.toFixed(4)}) [${turns} turns]`);

    return { output, tokenUsage };
  }

  _estimateCost(inputTokens, outputTokens) {
    const rates = {
      'gpt-4o':            { input: 2.50,  output: 10.0  },
      'gpt-4o-mini':       { input: 0.15,  output: 0.60  },
      'gpt-4-turbo':       { input: 10.0,  output: 30.0  },
      'o3':                { input: 10.0,  output: 40.0  },
      'o3-mini':           { input: 1.10,  output: 4.40  },
    };
    const r = rates[this.model] || { input: 2.50, output: 10.0 };
    return (inputTokens * r.input + outputTokens * r.output) / 1_000_000;
  }
}

module.exports = { OpenAIProvider };
