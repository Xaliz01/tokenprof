'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildUiData } = require('../lib/ui-data');
const { buildOptimizeData } = require('../lib/optimize');
const { buildUiLoop } = require('../lib/ui-loop');
const { buildOptimizeVerdict } = require('../lib/optimize-verdict');
const { runAudit, redactAuditResult, buildAuditPrompt } = require('../lib/audit');
const { createRedactor } = require('../lib/redact');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { loadSessions, findSession } = require('../lib/storage');
const { setAnnotation, getAnnotation } = require('../lib/annotations');

const DEFAULT_PORT = 4173;
const HOST = '127.0.0.1';
const DASHBOARD_PATH = path.join(__dirname, '../ui/dashboard.html');

function loadDashboardHtml() {
  return fs.readFileSync(DASHBOARD_PATH, 'utf8');
}

function parseQuery(urlPath) {
  const qIndex = urlPath.indexOf('?');
  if (qIndex === -1) return { pathname: urlPath, query: {} };
  const pathname = urlPath.slice(0, qIndex);
  const query = {};
  const search = urlPath.slice(qIndex + 1);
  for (const part of search.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
    const value = eq === -1 ? '' : decodeURIComponent(part.slice(eq + 1));
    query[key] = value;
  }
  return { pathname, query };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

function sendNotFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

const MAX_BODY_BYTES = 8192;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(text)); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function isValidSessionId(id) {
  if (!id || typeof id !== 'string') return false;
  if (id.length > 256) return false;
  if (/[/\\<>:"|?*\x00]/.test(id)) return false;
  return true;
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return null;
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    if (typeof t !== 'string') return null;
    const trimmed = t.trim();
    if (!trimmed || trimmed.length > 64) return null;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length > 20) return null;
  return out;
}

function matchSessionRoute(pathname) {
  const m = pathname.match(/^\/api\/sessions\/([^/]+)\/(approve|tags)$/);
  if (!m) return null;
  return { sessionId: decodeURIComponent(m[1]), action: m[2] };
}

/**
 * Create the localhost-only UI HTTP server (does not listen yet).
 */
function createUiServer(options = {}) {
  const redactLocked = Boolean(options.redact);
  const dataOptions = {
    cwd: options.cwd,
    root: options.root,
    file: options.file,
    redact: redactLocked,
    last: options.last ?? 50,
  };

  const server = http.createServer((req, res) => {
    try {
      const method = req.method || 'GET';
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method not allowed');
        return;
      }

      const { pathname, query } = parseQuery(req.url || '/');

      if (method === 'POST') {
        const route = matchSessionRoute(pathname);
        if (!route) { sendNotFound(res); return; }
        if (redactLocked) {
          sendJson(res, 403, { error: 'Mutations are disabled in --redact mode' });
          return;
        }
        if (!isValidSessionId(route.sessionId)) {
          sendJson(res, 400, { error: 'Invalid session id' });
          return;
        }
        handleSessionPost(route, req, res, dataOptions);
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        const html = loadDashboardHtml();
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(html),
          });
          res.end();
          return;
        }
        sendHtml(res, html);
        return;
      }

      if (pathname === '/api/data') {
        // Strict --redact enforcement: server flag always wins over ?redact=0.
        const requestRedact =
          query.redact === '1' || query.redact === 'true' || query.redact === 'yes';
        const payload = buildUiData({
          ...dataOptions,
          redact: redactLocked,
          requestRedact: redactLocked ? true : requestRedact,
        });
        payload.loop = buildUiLoop({
          ...dataOptions,
          redact: redactLocked,
          requestRedact: redactLocked ? true : requestRedact,
        });
        if (method === 'HEAD') {
          const body = JSON.stringify(payload);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end();
          return;
        }
        sendJson(res, 200, payload);
        return;
      }

      if (pathname === '/api/optimize') {
        const requestRedact =
          query.redact === '1' || query.redact === 'true' || query.redact === 'yes';
        try {
          const payload = buildOptimizeData({
            ...dataOptions,
            session: query.session || null,
            redact: redactLocked,
            requestRedact: redactLocked ? true : requestRedact,
          });
          if (method === 'HEAD') {
            const body = JSON.stringify(payload);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Length': Buffer.byteLength(body),
            });
            res.end();
            return;
          }
          sendJson(res, 200, payload);
        } catch (err) {
          const code = err && err.code;
          const status = code === 'SESSION_NOT_FOUND' || code === 'AMBIGUOUS_SESSION' ? 404 : 500;
          sendJson(res, status, {
            error: err && err.message ? err.message : String(err),
          });
        }
        return;
      }

      if (pathname === '/api/verdict') {
        const before = query.before || query.a || '';
        const after = query.after || query.b || '';
        if (!before || !after) {
          sendJson(res, 400, { error: 'before and after session ids are required' });
          return;
        }
        try {
          const payload = buildOptimizeVerdict({
            ...dataOptions,
            before,
            after,
            task: query.task || null,
          });
          const requestRedact =
            query.redact === '1' || query.redact === 'true' || query.redact === 'yes';
          if (redactLocked || requestRedact) {
            payload.redact = true;
            if (payload.task_id) payload.task_id = 'task';
            if (payload.before) payload.before.task_id = payload.before.task_id ? 'task' : null;
            if (payload.after) payload.after.task_id = payload.after.task_id ? 'task' : null;
            if (payload.bench && Array.isArray(payload.bench.tasks)) {
              payload.bench = {
                tasks: payload.bench.tasks.map((task, i) => ({
                  ...task,
                  task_id: `task-${i + 1}`,
                })),
              };
            }
          }
          if (method === 'HEAD') {
            const body = JSON.stringify(payload);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Length': Buffer.byteLength(body),
            });
            res.end();
            return;
          }
          sendJson(res, 200, payload);
        } catch (err) {
          const code = err && err.code;
          const status = code === 'SESSION_NOT_FOUND' || code === 'AMBIGUOUS_SESSION' ? 404 : 500;
          sendJson(res, status, {
            error: err && err.message ? err.message : String(err),
          });
        }
        return;
      }

      if (pathname === '/api/audit') {
        const requestRedact =
          query.redact === '1' || query.redact === 'true' || query.redact === 'yes';
        try {
          const auditRoot = dataOptions.root
            ? path.resolve(dataOptions.root)
            : dataOptions.cwd
              ? path.resolve(dataOptions.cwd)
              : process.cwd();
          let payload = runAudit(auditRoot);
          if (redactLocked || requestRedact) {
            const repoName = path.basename(auditRoot);
            const redactor = createRedactor({ repoName });
            for (const f of payload.details.file_sizing.oversized || []) {
              redactor.redactPath(f.path);
            }
            for (const entry of payload.suggested_cursorignore || []) {
              redactor.redactPath(entry);
            }
            for (const entry of payload.suggested_contracts || []) {
              redactor.redactPath(entry);
            }
            for (const entry of payload.details.instructions.alwaysApply?.paths || []) {
              redactor.redactPath(entry);
            }
            for (const entry of payload.details.instructions.globRules?.paths || []) {
              redactor.redactPath(entry);
            }
            payload = redactAuditResult(payload, redactor);
            payload.redact = true;
          }
          payload.prompt = buildAuditPrompt(payload);
          if (method === 'HEAD') {
            const body = JSON.stringify(payload);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Length': Buffer.byteLength(body),
            });
            res.end();
            return;
          }
          sendJson(res, 200, payload);
        } catch (err) {
          sendJson(res, 500, {
            error: err && err.message ? err.message : String(err),
          });
        }
        return;
      }

      sendNotFound(res);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  return server;
}

function resolveWorkspaceForApi(dataOptions) {
  return resolveWorkspaceRoot({
    cwd: dataOptions.cwd,
    root: dataOptions.root,
  });
}

function handleSessionPost(route, req, res, dataOptions) {
  readJsonBody(req)
    .then((body) => {
      const workspaceRoot = resolveWorkspaceForApi(dataOptions);
      const sessions = loadSessions(workspaceRoot);
      const session = findSession(sessions, route.sessionId);
      if (!session) {
        sendJson(res, 404, { error: `Session not found: ${route.sessionId}` });
        return;
      }
      const id = session.session_id;

      if (route.action === 'approve') {
        if (typeof body.approved !== 'boolean' && body.approved !== null) {
          sendJson(res, 400, { error: '"approved" must be a boolean or null' });
          return;
        }
        const patch = {
          success: body.approved,
          source: 'ui',
        };
        if (body.task_id !== undefined) {
          if (body.task_id !== null && typeof body.task_id !== 'string') {
            sendJson(res, 400, { error: '"task_id" must be a string or null' });
            return;
          }
          patch.task_id = body.task_id || null;
        }
        const note = setAnnotation(workspaceRoot, id, patch);
        sendJson(res, 200, { session_id: id, success: note.success, task_id: note.task_id || null, tags: Array.isArray(note.tags) ? note.tags : [] });
        return;
      }

      if (route.action === 'tags') {
        const existing = getAnnotation(workspaceRoot, id) || {};
        let newTags;

        if (Array.isArray(body.tags)) {
          newTags = sanitizeTags(body.tags);
          if (!newTags) {
            sendJson(res, 400, { error: '"tags" must be an array of non-empty strings (max 20 tags, max 64 chars each)' });
            return;
          }
        } else if (Array.isArray(body.add) || Array.isArray(body.remove)) {
          const current = Array.isArray(existing.tags) ? existing.tags : [];
          const addArr = Array.isArray(body.add) ? body.add : [];
          const removeSet = new Set(Array.isArray(body.remove) ? body.remove : []);
          for (const t of addArr) {
            if (typeof t !== 'string' || !t.trim() || t.trim().length > 64) {
              sendJson(res, 400, { error: 'Each tag in "add" must be a non-empty string (max 64 chars)' });
              return;
            }
          }
          const merged = current.filter((t) => !removeSet.has(t));
          for (const t of addArr) {
            const trimmed = t.trim();
            if (trimmed && !merged.includes(trimmed)) merged.push(trimmed);
          }
          if (merged.length > 20) {
            sendJson(res, 400, { error: 'Maximum of 20 tags per session' });
            return;
          }
          newTags = merged;
        } else {
          sendJson(res, 400, { error: 'Provide "tags" (array) or "add"/"remove" (arrays)' });
          return;
        }

        const note = setAnnotation(workspaceRoot, id, { tags: newTags });
        sendJson(res, 200, {
          session_id: id,
          tags: Array.isArray(note.tags) ? note.tags : [],
          success: typeof note.success === 'boolean' ? note.success : null,
          task_id: note.task_id || null,
        });
        return;
      }

      sendNotFound(res);
    })
    .catch((err) => {
      const message = err && err.message ? err.message : String(err);
      if (message.includes('too large')) {
        sendJson(res, 413, { error: message });
      } else {
        sendJson(res, 400, { error: message });
      }
    });
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

/**
 * Bind to preferred port. When port was not explicit and is busy, try the next ports.
 * `--port 0` binds an ephemeral free port.
 */
async function listenWithFallback(server, preferredPort, portExplicit) {
  if (preferredPort === 0) {
    return listenOnce(server, 0);
  }

  if (portExplicit) {
    return listenOnce(server, preferredPort);
  }

  const maxAttempts = 30;
  let lastErr = null;
  for (let i = 0; i < maxAttempts; i += 1) {
    const port = preferredPort + i;
    try {
      return await listenOnce(server, port);
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'EADDRINUSE') {
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`Could not bind a free port near ${preferredPort}`);
}

function openBrowser(url) {
  const platform = process.platform;
  try {
    let child;
    if (platform === 'darwin') {
      child = spawn('open', [url], { stdio: 'ignore', detached: true });
    } else if (platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
    } else {
      child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
    }
    child.on('error', () => {
      /* never fail the server if the browser cannot open */
    });
    child.unref();
  } catch {
    /* never fail the server if the browser cannot open */
  }
}

/**
 * Start the UI server. Returns { server, port, url, close }.
 * When options.block is true (CLI default), waits until SIGINT/SIGTERM.
 */
async function startUiServer(options = {}) {
  const preferredPort =
    options.port == null || options.port === '' ? DEFAULT_PORT : Number(options.port);
  if (Number.isNaN(preferredPort) || preferredPort < 0) {
    throw new Error(`Invalid --port value: ${options.port}`);
  }

  const portExplicit = Boolean(options.portExplicit);
  const server = createUiServer(options);
  const port = await listenWithFallback(server, preferredPort, portExplicit);
  const url = `http://${HOST}:${port}`;

  const close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });

  return { server, port, url, host: HOST, close };
}

async function uiCommand(args) {
  const portExplicit = args.port != null;
  const preferredPort = portExplicit ? Number(args.port) : DEFAULT_PORT;

  const started = await startUiServer({
    port: preferredPort,
    portExplicit,
    redact: Boolean(args.redact),
    file: args.file || null,
    root: args.root || null,
    cwd: args.cwd || null,
    last: args.last ?? 50,
  });

  process.stdout.write(`tokenprof UI running at ${started.url} (Ctrl+C to stop)\n`);

  if (!args.noOpen) {
    openBrowser(started.url);
  }

  await new Promise((resolve) => {
    const shutdown = () => {
      started.close().then(resolve).catch(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

module.exports = {
  uiCommand,
  createUiServer,
  startUiServer,
  openBrowser,
  loadDashboardHtml,
  DEFAULT_PORT,
  HOST,
};
