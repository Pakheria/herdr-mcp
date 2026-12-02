// Minimal MCP server (Streamable HTTP, JSON responses, OAuth) exposing herdr (hc) across all machines.
// Implements MCP 2026-07-28 io.modelcontextprotocol/tasks extension + herdr_wait.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createOAuth } from './oauth.mjs';

const PORT = Number(process.env.PORT || 8791);
const env = (k) => { const v = process.env[k]; if (!v || v.length < 16) { console.error(k + ' missing or < 16 chars'); process.exit(1); } return v; };
const oauth = createOAuth({ clientId: env('OAUTH_CLIENT_ID'), clientSecret: env('OAUTH_CLIENT_SECRET'), password: env('APPROVE_PASSWORD'), stateFile: process.env.STATE_FILE || new URL('./state.json', import.meta.url).pathname });

const TASKS_EXT = 'io.modelcontextprotocol/tasks';
const CLIENT_CAPS_META = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO = { name: 'herdr-mcp', version: '0.2.0' };
const SERVER_CAPS = { tools: {}, extensions: { [TASKS_EXT]: {} } };

const str = (description) => ({ type: 'string', description });
const on = str('Machine name from herdr_machines; omit for this machine');
const term = str('Terminal: t7, a name, or machine/t7');
const argv = { type: 'array', items: { type: 'string' }, description: 'Program and arguments, no shell' };

const TOOLS = {
  herdr_machines: { d: 'List herdr machines and their state', s: {}, r: [], a: () => ['machine', 'ls', '--json'] },
  herdr_ls: { d: 'List terminals on all machines', s: { all: { type: 'boolean', description: 'Include finished' } }, r: [],
    a: (x) => ['ls', '--json', ...(x.all ? ['--all'] : [])] },
  herdr_read: { d: 'Read a terminal screen and history', s: { terminal: term, lines: { type: 'integer', description: 'History lines above screen' } }, r: ['terminal'],
    a: (x) => ['read', '--lines', String(x.lines ?? 200), '--', x.terminal] },
  herdr_send: { d: 'Paste text into a terminal and press Enter', s: { terminal: term, text: str('Text to submit') }, r: ['terminal', 'text'],
    a: (x) => ['send', '--json', '--', x.terminal, x.text] },
  herdr_keys: { d: 'Press named keys in a terminal (enter, esc, up, ctrl+c)', s: { terminal: term, keys: { type: 'array', items: { type: 'string' } } }, r: ['terminal', 'keys'],
    a: (x) => ['keys', '--json', '--', x.terminal, ...x.keys] },
  herdr_interrupt: { d: 'Press the stop key in a terminal', s: { terminal: term }, r: ['terminal'], a: (x) => ['interrupt', '--json', '--', x.terminal] },
  herdr_exec: { d: 'Run one program without a terminal, return output and exit code', s: { argv, on, cwd: str('Working directory'), timeout: { type: 'integer', description: 'Seconds, max 600' } }, r: ['argv'],
    a: (x) => ['exec', ...(x.on ? ['--on', x.on] : []), ...(x.cwd ? ['--cwd', x.cwd] : []), '--timeout', String(x.timeout ?? 60), '--', ...x.argv] },
  herdr_run: { d: 'Start a program in a new persistent terminal (background)', s: { argv, on, cwd: str('Working directory'), name: str('Terminal name') }, r: ['argv'],
    a: (x) => ['run', '--json', '--bg', '--no-parent', ...(x.on ? ['--on', x.on] : []), ...(x.cwd ? ['--cwd', x.cwd] : []), ...(x.name ? ['--name', x.name] : []), '--', ...x.argv] },
  herdr_wait: { d: 'Wait for a terminal to finish, then return its exit code and output', s: { terminal: term, timeout: { type: 'integer', description: 'Seconds, default 300, max 540' }, lines: { type: 'integer', description: 'History lines to return, default 80' } }, r: ['terminal'],
    h: async (x) => {
      const summary = await waitSummary(x.terminal, Math.min(Math.max(1, Math.trunc(x.timeout ?? 300)), 540), Math.max(1, Math.trunc(x.lines ?? 80)));
      return { content: [{ type: 'text', text: JSON.stringify(summary) }], isError: false };
    } },
  herdr_run_task: { d: 'Start a program in a new terminal as a background MCP task', s: { argv, on, cwd: str('Working directory'), name: str('Terminal name') }, r: ['argv'],
    h: async (x, params) => {
      const r = await hc(['run', '--json', '--bg', '--no-parent', ...(x.on ? ['--on', x.on] : []), ...(x.cwd ? ['--cwd', x.cwd] : []), ...(x.name ? ['--name', x.name] : []), '--', ...x.argv]);
      if (r.isError) return { content: [{ type: 'text', text: r.text }], isError: true };
      let info = {}; try { info = JSON.parse(r.text); } catch {}
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const task = {
        taskId: randomBytes(24).toString('hex'),
        status: 'working',
        statusMessage: info.address ? `Running in terminal ${info.address}` : 'Running',
        createdAt: nowIso,
        lastUpdatedAt: nowIso,
        ttlMs: TASK_TTL,
        pollIntervalMs: TASK_POLL,
        terminal: info.address || null,
        expiresAt: nowMs + TASK_TTL,
      };
      // Durably register before responding so immediate tasks/get always resolves.
      tasks.set(task.taskId, task);
      if (task.terminal) watch(task);
      else {
        task.status = 'failed';
        task.statusMessage = 'Failed to parse terminal address from herdr run';
        task.error = { code: -32603, message: task.statusMessage };
      }
      if (hasTasksCapability(params)) {
        return {
          resultType: 'task',
          taskId: task.taskId,
          status: task.status,
          statusMessage: task.statusMessage,
          createdAt: task.createdAt,
          lastUpdatedAt: task.lastUpdatedAt,
          ttlMs: task.ttlMs,
          pollIntervalMs: task.pollIntervalMs,
        };
      }
      // Non-tasks clients MUST NOT receive CreateTaskResult; return a standard CallToolResult.
      return {
        content: [{ type: 'text', text: JSON.stringify({ terminal: task.terminal, taskId: task.taskId, status: task.status, note: 'Client did not declare io.modelcontextprotocol/tasks; call herdr_wait on terminal to await completion.' }) }],
        isError: false,
      };
    } },
  herdr_file_read: { d: 'Read a text file here or on a machine', s: { path: str('File path'), on }, r: ['path'],
    a: (x) => ['file', 'read', ...(x.on ? ['--on', x.on] : []), '--', x.path] },
};

const hc = (args) => new Promise((resolve) => {
  execFile('hc', args, { timeout: 660_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
    const code = err ? (err.code ?? 'error') : 0;
    resolve({ text: [stdout, stderr && '[stderr] ' + stderr, code !== 0 && '[exit ' + code + ']'].filter(Boolean).join('\n'), isError: code !== 0 });
  });
});

// In-memory task store for the MCP 2026-07-28 io.modelcontextprotocol/tasks extension.
const TASK_TTL = 3_600_000, TASK_POLL = 3_000;
const tasks = new Map();
setInterval(() => { const now = Date.now(); for (const [id, t] of tasks) if (t.expiresAt <= now) tasks.delete(id); }, 60_000).unref();

const hasTasksCapability = (p) => Boolean(p?._meta?.[CLIENT_CAPS_META]?.extensions?.[TASKS_EXT]);
const missingTasksCapError = () => ({
  code: -32021,
  message: 'Missing required client capability',
  data: { requiredCapabilities: { extensions: { [TASKS_EXT]: {} } } },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const taskView = (t) => ({
  resultType: 'complete',
  taskId: t.taskId,
  status: t.status,
  ...(t.statusMessage ? { statusMessage: t.statusMessage } : {}),
  createdAt: t.createdAt,
  lastUpdatedAt: t.lastUpdatedAt,
  ttlMs: t.ttlMs,
  ...(t.status === 'working' || t.status === 'input_required' ? { pollIntervalMs: t.pollIntervalMs } : {}),
  ...(t.status === 'completed' && t.result ? { result: t.result } : {}),
  ...(t.status === 'failed' && t.error ? { error: t.error } : {}),
});

const terminals = async () => { try { return JSON.parse((await hc(['ls', '--json', '--all'])).text).terminals || []; } catch { return []; } };
const readTerm = async (address, lines) => (await hc(['read', '--lines', String(lines), '--', address])).text;

const matchTerminal = (list, key) => {
  const byAddr = list.find((i) => i.address === key);
  if (byAddr) return byAddr;
  const byName = list.filter((i) => i.name === key);
  if (!byName.length) return null;
  // Prefer an active terminal with that name over older finished runs; otherwise most recent.
  return byName.find((i) => i.state === 'live') || byName[byName.length - 1];
};

const waitTerm = async (key, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const t = matchTerminal(await terminals(), key);
    if (t && t.state !== 'live') return { t, timedOut: false };
    if (Date.now() >= end) return { t: t || null, timedOut: true };
    await sleep(Math.min(2000, Math.max(100, end - Date.now())));
  }
};

const waitSummary = async (key, timeout, lines) => {
  const { t, timedOut } = await waitTerm(key, timeout * 1000);
  return {
    terminal: t ? t.address : key,
    name: t ? (t.name ?? null) : null,
    state: t ? t.state : 'unknown',
    exit_code: t ? (t.exit_code ?? null) : null,
    timed_out: timedOut,
    output: t ? await readTerm(t.address, lines) : '',
  };
};

const watch = async (task) => {
  const { t, timedOut } = await waitTerm(task.terminal, TASK_TTL);
  if (task.status === 'cancelled') return;
  task.lastUpdatedAt = new Date().toISOString();
  if (!t || timedOut) {
    task.status = 'failed';
    task.statusMessage = timedOut ? 'Terminal did not finish within ttlMs' : 'Terminal not found';
    task.error = { code: -32603, message: task.statusMessage };
    return;
  }
  const output = await readTerm(t.address, 200);
  const exitCode = t.exit_code ?? null;
  task.status = 'completed';
  task.statusMessage = exitCode === 0 ? `Terminal ${t.address} exited with code 0` : `Terminal ${t.address} finished (exit_code=${exitCode})`;
  task.result = {
    content: [{ type: 'text', text: JSON.stringify({ terminal: t.address, name: t.name ?? null, state: t.state, exit_code: exitCode, output }) }],
    isError: exitCode !== null && exitCode !== 0,
  };
};

const validate = (t, x) => {
  for (const k of t.r) if (x[k] === undefined) return 'missing ' + k;
  for (const [k, v] of Object.entries(x)) {
    const sch = t.s[k];
    if (!sch) return 'unknown argument ' + k;
    const ok = sch.type === 'array' ? Array.isArray(v) && v.length > 0 && v.every((i) => typeof i === 'string')
      : sch.type === 'integer' ? Number.isInteger(v) : typeof v === sch.type;
    if (!ok) return 'bad type for ' + k;
  }
  return null;
};

const requireTask = (p) => {
  if (!hasTasksCapability(p)) throw missingTasksCapError();
  if (typeof p.taskId !== 'string' || !p.taskId) throw { code: -32602, message: 'Failed to retrieve task: Invalid taskId' };
  const t = tasks.get(p.taskId);
  if (!t) throw { code: -32602, message: 'Failed to retrieve task: Task not found' };
  if (t.expiresAt <= Date.now()) { tasks.delete(p.taskId); throw { code: -32602, message: 'Failed to retrieve task: Task has expired' }; }
  return t;
};

const handle = async (m) => {
  const p = m.params || {};
  switch (m.method) {
    case 'initialize':
      return { protocolVersion: p.protocolVersion || '2026-07-28', capabilities: SERVER_CAPS, serverInfo: SERVER_INFO };
    case 'server/discover':
      return { protocolVersion: '2026-07-28', capabilities: SERVER_CAPS, serverInfo: SERVER_INFO };
    case 'ping': return {};
    case 'tools/list':
      return { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.d, inputSchema: { type: 'object', properties: t.s, required: t.r, additionalProperties: false } })) };
    case 'tools/call': {
      const t = TOOLS[p.name];
      if (!t) throw { code: -32602, message: 'unknown tool ' + p.name };
      const x = p.arguments || {};
      const bad = validate(t, x);
      if (bad) return { content: [{ type: 'text', text: bad }], isError: true };
      const args = t.h ? null : t.a(x);
      console.log(new Date().toISOString(), 'call', p.name, JSON.stringify(args || x));
      if (t.h) return await t.h(x, p);
      const r = await hc(args);
      return { content: [{ type: 'text', text: r.text }], isError: r.isError };
    }
    case 'tasks/get': {
      const t = requireTask(p);
      return taskView(t);
    }
    case 'tasks/cancel': {
      const t = requireTask(p);
      if (t.status === 'working' || t.status === 'input_required') {
        t.status = 'cancelled';
        t.statusMessage = 'Cancelled by client';
        t.lastUpdatedAt = new Date().toISOString();
        if (t.terminal) await hc(['kill', t.terminal]);
      }
      return { resultType: 'complete' };
    }
    case 'tasks/update': {
      requireTask(p);
      // No herdr tasks currently enter input_required; acknowledge per 2026-07-28 spec.
      return { resultType: 'complete' };
    }
    default: throw { code: -32601, message: 'method not found: ' + m.method };
  }
};

const reply = async (m) => {
  if (m.id === undefined) return null; // notification
  try { return { jsonrpc: '2.0', id: m.id, result: await handle(m) }; }
  catch (e) {
    const error = { code: e.code || -32603, message: e.message || String(e), ...(e.data ? { data: e.data } : {}) };
    return { jsonrpc: '2.0', id: m.id, error };
  }
};

const server = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  res.on('finish', () => console.log(new Date().toISOString(), req.method, path, res.statusCode, 'auth=' + (req.headers.authorization || '').split(' ')[0], req.headers['user-agent'] || ''));
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 1 << 20) req.destroy(); });
  req.on('end', async () => {
    const origin = 'https://' + req.headers.host;
    const form = (req.headers['content-type'] || '').includes('urlencoded') ? new URLSearchParams(body) : new URLSearchParams();
    if (oauth.route(req, res, form, origin, path, body)) return;
    if (path !== '/mcp') { res.writeHead(404).end(); return; }
    if (!oauth.bearer(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource"' }).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    let msg;
    try { msg = JSON.parse(body); } catch { res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); return; }
    const out = Array.isArray(msg) ? (await Promise.all(msg.map(reply))).filter(Boolean) : await reply(msg);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
  });
});
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.requestTimeout = 0;
server.listen(PORT, '127.0.0.1', () => console.log('herdr-mcp on 127.0.0.1:' + PORT));
