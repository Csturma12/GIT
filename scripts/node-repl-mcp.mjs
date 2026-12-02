#!/usr/bin/env node
// Persistent Node.js REPL exposed as a Model Context Protocol (MCP) server.
//
// This is the Claude Code equivalent of Codex's bundled `node_repl` tool: it
// keeps a long-lived Node context alive for the duration of the session, so
// variables, `const`/`let`/`function`/`class` declarations, `require`d modules,
// and any other state persist across separate `node_eval` calls. Top-level
// `await` is supported.
//
// Transport: newline-delimited JSON-RPC 2.0 over stdio (the MCP stdio
// transport). stdout is reserved exclusively for protocol messages, so all
// `console` output produced by evaluated code is captured and returned in the
// tool result instead of being written to the real stdout.
//
// Zero runtime dependencies — only Node built-ins.

import vm from 'node:vm';
import util from 'node:util';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createRequire } from 'node:module';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'node-repl', version: '1.1.0' };
const DEFAULT_TIMEOUT_MS = 30_000;

// --- stdout is the JSON-RPC channel; never write anything else to it. ---
// Keep a private handle to the real stdout writer for protocol messages, then
// redirect process.stdout/stderr so that *anything* evaluated code prints —
// including via host-side consoles such as require('node:console') or a
// required module's own logging — lands in the capture buffer instead of
// corrupting the JSON-RPC stream.
const writeProtocol = process.stdout.write.bind(process.stdout);
function send(message) {
  writeProtocol(JSON.stringify(message) + '\n');
}

let captureBuffer = '';
function capture(chunk, encoding, cb) {
  captureBuffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
  const done = typeof encoding === 'function' ? encoding : cb;
  if (typeof done === 'function') done();
  return true;
}
process.stdout.write = capture;
process.stderr.write = capture;

// A stray rejection or exception from user code (e.g. a timer callback) must
// never take the server down. Report it in the next result instead.
process.on('unhandledRejection', (reason) => {
  captureBuffer += `Unhandled rejection: ${cleanStack(reason)}\n`;
});
process.on('uncaughtException', (err) => {
  captureBuffer += `Uncaught exception: ${cleanStack(err)}\n`;
});

// `require` resolved relative to the project root, so evaluated code can pull
// in both Node built-ins and the project's own modules / dependencies.
const projectRequire = createRequire(path.join(process.cwd(), 'index.js'));

// Build (or rebuild) the persistent evaluation context. Each context gets its
// own console and tracked timer functions, so a reset can cancel every timer
// the old context scheduled and silence anything it still tries to print.
let context;
let disposeContext = () => {};
function createContext() {
  disposeContext();
  let alive = true;
  const timeouts = new Set();
  const intervals = new Set();
  const immediates = new Set();
  const sink = new Writable({
    write(chunk, _enc, cb) { if (alive) captureBuffer += chunk.toString(); cb(); },
  });
  const sandbox = {
    console: new console.Console({ stdout: sink, stderr: sink }),
    require: projectRequire,
    process,
    Buffer,
    setTimeout: (fn, ms, ...a) => {
      const t = setTimeout((...x) => { timeouts.delete(t); fn(...x); }, ms, ...a);
      timeouts.add(t);
      return t;
    },
    clearTimeout: (t) => { timeouts.delete(t); clearTimeout(t); },
    setInterval: (fn, ms, ...a) => { const t = setInterval(fn, ms, ...a); intervals.add(t); return t; },
    clearInterval: (t) => { intervals.delete(t); clearInterval(t); },
    setImmediate: (fn, ...a) => {
      const t = setImmediate((...x) => { immediates.delete(t); fn(...x); }, ...a);
      immediates.add(t);
      return t;
    },
    clearImmediate: (t) => { immediates.delete(t); clearImmediate(t); },
    queueMicrotask,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    structuredClone, fetch, AbortController,
    __filename: 'node_eval',
    __dirname: process.cwd(),
  };
  context = vm.createContext(sandbox);
  disposeContext = () => {
    alive = false;
    timeouts.forEach(clearTimeout);
    intervals.forEach(clearInterval);
    immediates.forEach(clearImmediate);
  };
}
createContext();

function compiles(src) {
  try {
    return new vm.Script(src, { filename: 'node_eval' });
  } catch {
    return null;
  }
}

// For a statement block containing top-level `await`, find the longest
// trailing piece that is a standalone expression so its value can be returned.
// Every candidate is compile-checked, so a wrong split simply doesn't parse.
function asyncStatementsWithValue(code) {
  const body = code.replace(/[\s;]+$/, '');
  for (let i = -1; i < body.length; i++) {
    if (i >= 0 && body[i] !== ';' && body[i] !== '\n') continue;
    const head = body.slice(0, i + 1);
    const tail = body.slice(i + 1);
    if (!tail.trim()) continue;
    const src = `(async () => { ${head}\n; return (${tail}\n); })()`;
    if (compiles(src)) return src;
  }
  return null;
}

// Evaluate code in the persistent context. A staged cascade of wrappings is
// tried in order; each candidate is *compiled* first, and only run if it
// compiles, so a candidate that fails to parse never executes (no risk of
// double-running side effects). The forms, in order:
//   1. object literal        -> only for input that looks like `{ ... }`
//   2. statements            -> the script's completion value is returned, and
//                               function/class/let/const/var declarations
//                               persist in the context
//   3. async expression      -> a single top-level `await` expression
//   4. async statements      -> statement block with top-level `await`,
//                               returning the final expression's value
//   5. async statements      -> same, when no final expression can be split off
// A returned promise (thenable) is awaited, so rejections become tool errors.
// Execution is bounded: synchronous code by the vm timeout, async by a race.
async function runEval(code, timeoutMs) {
  captureBuffer = '';
  const candidates = [];
  if (/^\s*\{/.test(code) && /\}\s*;?\s*$/.test(code)) candidates.push(`(${code}\n)`);
  candidates.push(code);
  candidates.push(`(async () => (${code}\n))()`);
  const withValue = asyncStatementsWithValue(code);
  if (withValue) candidates.push(withValue);
  candidates.push(`(async () => { ${code}\n })()`);

  // If nothing compiles, report the error from the plain-statements form: it
  // points at the user's own code rather than at one of the wrappers.
  let reportedCompileError;
  for (const src of candidates) {
    let script;
    try {
      script = new vm.Script(src, { filename: 'node_eval' });
    } catch (err) {
      if (src === code) reportedCompileError = err;
      continue; // Doesn't parse in this form — try the next.
    }
    let timer;
    try {
      let result = script.runInContext(context, { timeout: timeoutMs });
      if (result && typeof result.then === 'function') {
        const pending = Promise.resolve(result);
        pending.catch(() => {}); // Never leave it unhandled, even after a timeout.
        result = await Promise.race([
          pending,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Evaluation timed out after ${timeoutMs}ms (async work abandoned; state is kept — use node_reset to clear it).`)),
              timeoutMs,
            );
          }),
        ]);
      }
      return { failed: false, result, output: captureBuffer };
    } catch (err) {
      // Compiled and ran, but threw — a genuine runtime error, whatever the
      // thrown value (including `throw null` / `throw 0`).
      return { failed: true, err, output: captureBuffer };
    } finally {
      clearTimeout(timer);
    }
  }
  return { failed: true, err: reportedCompileError, output: captureBuffer };
}

// Strip the server's own frames from an error stack so it reads like a REPL.
function cleanStack(err) {
  const raw = err && err.stack ? err.stack : 'Uncaught ' + util.inspect(err);
  const drop = /node-repl-mcp\.mjs|node:vm|node:internal|Script\.runInContext/;
  return raw
    .split('\n')
    .filter((line) => !drop.test(line))
    .join('\n')
    .trimEnd();
}

function formatResult({ failed, err, result, output }) {
  let text = output || '';
  const sep = () => (text && !text.endsWith('\n') ? '\n' : '');
  if (failed) {
    text += sep() + cleanStack(err);
  } else if (result !== undefined) {
    text += sep() + util.inspect(result, { depth: 4, colors: false });
  }
  if (text === '') text = '(no output)';
  return text;
}

const TOOLS = [
  {
    name: 'node_eval',
    description:
      'Evaluate JavaScript / Node.js code in a persistent REPL session. ' +
      'Variables and declarations (const/let/var/function/class) and require()d ' +
      'modules persist across calls, exactly like an interactive Node REPL. ' +
      'Top-level await is supported, and a returned promise is awaited. Returns ' +
      'captured console output plus the value of the final expression. Each call ' +
      `is bounded by timeout_ms (default ${DEFAULT_TIMEOUT_MS}). Note: in code that ` +
      'uses top-level await, declarations do not persist — assign without a ' +
      'declaration keyword (e.g. `data = await fetch(url)`) so the value lands ' +
      'on the persistent global scope.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'JavaScript source to evaluate.' },
        timeout_ms: {
          type: 'number',
          description: `Maximum run time in milliseconds (default ${DEFAULT_TIMEOUT_MS}).`,
        },
      },
      required: ['code'],
    },
  },
  {
    name: 'node_reset',
    description: 'Discard all REPL state and start a fresh, empty Node context.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function handleToolCall(params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  if (name === 'node_eval') {
    const requested = Number(args.timeout_ms);
    const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_TIMEOUT_MS;
    const outcome = await runEval(String(args.code ?? ''), timeoutMs);
    return { content: [{ type: 'text', text: formatResult(outcome) }], isError: outcome.failed };
  }
  if (name === 'node_reset') {
    createContext();
    return { content: [{ type: 'text', text: 'REPL context reset.' }] };
  }
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

async function handleMessage(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return; // Ignore unparseable input.
  }

  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  try {
    switch (method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
        return;
      case 'tools/list':
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      case 'tools/call': {
        const result = await handleToolCall(params);
        send({ jsonrpc: '2.0', id, result });
        return;
      }
      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      default:
        // Notifications (no id) need no response; requests for unknown methods do.
        if (isRequest) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
    }
  } catch (err) {
    if (isRequest) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err && err.message ? err.message : err) } });
    }
  }
}

// --- Read newline-delimited JSON-RPC from stdin. ---
// Messages are handled strictly in order: each is chained onto the previous
// one's completion so evaluations never interleave or race a reset.
let buffer = '';
let queue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) queue = queue.then(() => handleMessage(line));
  }
});
process.stdin.on('end', () => process.exit(0));
