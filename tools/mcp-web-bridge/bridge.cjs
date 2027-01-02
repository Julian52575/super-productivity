#!/usr/bin/env node
/**
 * stdio MCP server that hands tool calls to Super Productivity running in a
 * browser tab on the same computer.
 *
 * A page cannot be connected to, so it connects here: it holds GET /connect
 * open, receives requests on that stream and posts each answer to /reply. The
 * tools, permissions and validation all live in the page; this script stores
 * nothing. No dependencies, so it runs on a bare Node (18+).
 *
 * An assistant starts one bridge per session but the page can only reach one
 * port. The first bridge owns it; the others relay through POST /mcp and take
 * over when it exits.
 */
'use strict';

const http = require('node:http');
const readline = require('node:readline');
const { createHash, timingSafeEqual } = require('node:crypto');

const HOST = '127.0.0.1';
const PORT = Number(process.env.SP_BRIDGE_PORT || 3877);
const ACCESS_KEY = process.env.SP_ACCESS_KEY || '';
const APP_ORIGIN = process.env.SP_APP_ORIGIN || '';

// Longer than the app's own 45 s capture budget.
const REQUEST_TIMEOUT_MS = 60000;
// The page retries every 5 s, so a request that arrives first waits for it.
const PAGE_WAIT_MS = Number(process.env.SP_BRIDGE_PAGE_WAIT_MS || 7000);
const TAKEOVER_INTERVAL_MS = 5000;
// A tool result carries its data twice, each up to 256 KB before escaping.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const NOT_CONNECTED =
  'Super Productivity is not connected. Ask the user to open it in Chrome or Edge on this ' +
  'computer, with assistant access switched on in Settings → Misc. A tab in the background ' +
  'can take a minute to reconnect.';
const OUTCOME_UNKNOWN =
  'Super Productivity did not answer. A change may or may not have been made: check before retrying.';

/** Offered while no page is connected, so the assistant can say what is missing. */
const OFFLINE_STATUS_TOOL = {
  name: 'get_status',
  title: 'Check connection',
  description:
    'Reports whether Super Productivity is ready. More tools appear once it is connected.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: {
    title: 'Check connection',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const log = (message) => process.stderr.write(`[super-productivity] ${message}\n`);

const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');

const resultFor = (id, result) => ({ jsonrpc: '2.0', id, result });
const errorFor = (id, code, message) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});
const toolErrorFor = (id, text) =>
  resultFor(id, { content: [{ type: 'text', text }], isError: true });

const failureFor = (message, text) =>
  message.method === 'tools/call'
    ? toolErrorFor(message.id, text)
    : errorFor(message.id, -32603, text);

// --- the connected page ------------------------------------------------------

let page = null;
let nextRequestId = 1;
const pending = new Map();
const pageWaiters = new Set();

// Whether the assistant last saw the offline tool list.
let isToolListStale = false;
let isInitialized = false;

const notifyToolsChanged = () => {
  isToolListStale = false;
  // Nothing may be sent before the handshake is complete.
  if (!isInitialized) {
    return;
  }
  write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
};

const waitForPage = () =>
  new Promise((resolve) => {
    if (page) {
      resolve(true);
      return;
    }
    const waiter = () => {
      clearTimeout(timer);
      pageWaiters.delete(waiter);
      resolve(!!page);
    };
    const timer = setTimeout(waiter, PAGE_WAIT_MS);
    pageWaiters.add(waiter);
  });

const connectPage = (res) => {
  page = res;
  log('Connected to the app.');
  res.on('close', () => {
    page = null;
    log('The app disconnected.');
    for (const settle of [...pending.values()]) {
      settle(null);
    }
  });
  for (const waiter of [...pageWaiters]) {
    waiter();
  }
  notifyToolsChanged();
};

/** Resolves to the page's JSON-RPC answer, or null when none came. */
const askPage = (message) =>
  new Promise((resolve) => {
    const requestId = nextRequestId++;
    const settle = (reply) => {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve(reply);
    };
    const timer = setTimeout(() => settle(null), REQUEST_TIMEOUT_MS);
    pending.set(requestId, settle);
    page.write(JSON.stringify({ requestId, message }) + '\n');
  });

const answerThroughPage = async (message) => {
  if (!(await waitForPage())) {
    return {
      isConnected: false,
      reply:
        message.method === 'tools/list'
          ? resultFor(message.id, { tools: [OFFLINE_STATUS_TOOL] })
          : toolErrorFor(message.id, NOT_CONNECTED),
    };
  }
  const reply = await askPage(message);
  return { isConnected: true, reply: reply || failureFor(message, OUTCOME_UNKNOWN) };
};

// --- HTTP --------------------------------------------------------------------

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest();
const EXPECTED_AUTH = sha256(`Bearer ${ACCESS_KEY}`);
const isAuthorized = (req) =>
  timingSafeEqual(sha256(req.headers.authorization || ''), EXPECTED_AUTH);

// A foreign Host means a DNS name was pointed at this port.
const isLocalHost = (host) => host === `${HOST}:${PORT}` || host === `localhost:${PORT}`;

const send = (res, status, body) => {
  res.writeHead(status, body ? { 'Content-Type': 'application/json' } : {});
  res.end(body && JSON.stringify(body));
};

const readJson = async (req) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error('Body too large');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const handlePageRequest = async (req, res, pathname) => {
  if (req.method === 'GET' && pathname === '/connect') {
    if (page) {
      send(res, 409);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-store',
    });
    // An empty line, so the page sees the connection before the first request.
    res.write('\n');
    connectPage(res);
  } else if (req.method === 'POST' && pathname === '/reply') {
    const { requestId, reply } = await readJson(req);
    const settle = pending.get(requestId);
    if (settle) {
      settle(reply);
    }
    send(res, 204);
  } else if (req.method === 'POST' && pathname === '/tools-changed') {
    notifyToolsChanged();
    send(res, 204);
  } else {
    send(res, 404);
  }
};

const handleHttp = async (req, res) => {
  const { pathname } = new URL(req.url, `http://${HOST}`);
  const origin = req.headers.origin;
  if (!isLocalHost(req.headers.host) || (origin && origin !== APP_ORIGIN)) {
    send(res, 403);
    return;
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      send(res, 204);
      return;
    }
  }
  if (!isAuthorized(req)) {
    send(res, 401);
    return;
  }
  if (origin) {
    await handlePageRequest(req, res, pathname);
  } else if (req.method === 'POST' && pathname === '/mcp') {
    send(res, 200, await answerThroughPage(await readJson(req)));
  } else {
    send(res, 404);
  }
};

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch(() => {
    if (!res.headersSent) {
      send(res, 400);
    }
  });
});

/** Resolves to whether this bridge owns the port. */
const tryListen = () =>
  new Promise((resolve) => {
    if (server.listening) {
      resolve(true);
      return;
    }
    const onError = (error) => {
      server.off('listening', onListening);
      if (error.code !== 'EADDRINUSE') {
        log(`Cannot listen on port ${PORT}: ${error.code}`);
      }
      resolve(false);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(true);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(PORT, HOST);
  });

// One attempt at a time: listen() throws when called again before it settled.
let listenAttempt = null;
const ensureListening = () => {
  listenAttempt ??= tryListen().finally(() => (listenAttempt = null));
  return listenAttempt;
};

// --- relaying through the bridge that owns the port ----------------------------

const postToOwner = (message) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: HOST,
        port: PORT,
        path: '/mcp',
        method: 'POST',
        timeout: REQUEST_TIMEOUT_MS + PAGE_WAIT_MS,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ACCESS_KEY}`,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(Object.assign(new Error('refused'), { status: res.statusCode }));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(JSON.stringify(message));
  });

const answer = async (message, isRetry = false) => {
  if (await ensureListening()) {
    return answerThroughPage(message);
  }
  try {
    return await postToOwner(message);
  } catch (error) {
    // Refused means nothing was sent: the owner just exited, so take over.
    if (error.code === 'ECONNREFUSED' && !isRetry) {
      return answer(message, true);
    }
    return {
      isConnected: false,
      reply: failureFor(
        message,
        error.status
          ? `Port ${PORT} is used by another program, or by a bridge with a different access key. Close other assistant sessions and retry.`
          : OUTCOME_UNKNOWN,
      ),
    };
  }
};

// --- stdio ---------------------------------------------------------------------

const handleMessage = async (message) => {
  const isRequest =
    message !== null &&
    typeof message === 'object' &&
    typeof message.method === 'string' &&
    (typeof message.id === 'string' || typeof message.id === 'number');
  if (!isRequest) {
    isInitialized ||= !!message && message.method === 'notifications/initialized';
    return;
  }
  switch (message.method) {
    case 'initialize': {
      const requested = message.params && message.params.protocolVersion;
      write(
        resultFor(message.id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: {
            name: 'super-productivity',
            title: 'Super Productivity',
            version: '1.0.0',
          },
        }),
      );
      return;
    }
    case 'ping':
      write(resultFor(message.id, {}));
      return;
    case 'tools/list':
    case 'tools/call': {
      const { isConnected, reply } = await answer(message);
      write(reply);
      if (message.method === 'tools/list') {
        isToolListStale = !isConnected;
      } else if (isConnected && isToolListStale) {
        // A relaying bridge does not see the page connect, only its answers.
        notifyToolsChanged();
      }
      return;
    }
    default:
      write(errorFor(message.id, -32601, 'Method not found'));
  }
};

if (!ACCESS_KEY || !APP_ORIGIN) {
  log(
    'SP_ACCESS_KEY and SP_APP_ORIGIN are required. Copy the command from Settings → Misc.',
  );
  process.exit(1);
}

void ensureListening();
setInterval(() => void ensureListening(), TAKEOVER_INTERVAL_MS).unref();

readline
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (!line.trim()) {
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(errorFor(null, -32700, 'Parse error'));
      return;
    }
    void handleMessage(message);
  })
  // The assistant closed the session.
  .on('close', () => process.exit(0));
