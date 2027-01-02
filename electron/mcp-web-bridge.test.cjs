const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const BRIDGE = path.resolve(__dirname, '../tools/mcp-web-bridge/bridge.cjs');
const KEY = 'sp_web_test';
const ORIGIN = 'https://app.example';

const getFreePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });

/** A bridge as an assistant starts it. */
const startBridge = (t, port, env = {}) => {
  const child = spawn(process.execPath, [BRIDGE], {
    env: {
      ...process.env,
      SP_BRIDGE_PORT: String(port),
      SP_BRIDGE_PAGE_WAIT_MS: '300',
      SP_ACCESS_KEY: KEY,
      SP_APP_ORIGIN: ORIGIN,
      ...env,
    },
  });
  t.after(() => child.kill());
  const messages = [];
  const waiters = new Set();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    messages.push(JSON.parse(line));
    waiters.forEach((check) => check());
  });
  const waitFor = (predicate) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const found = messages.find(predicate);
        if (found) {
          clearTimeout(timer);
          waiters.delete(check);
          resolve(found);
        }
      };
      const timer = setTimeout(
        () => reject(new Error(`no match in ${JSON.stringify(messages)}`)),
        10000,
      );
      waiters.add(check);
      check();
    });
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  const call = (message) => {
    send(message);
    return waitFor((m) => m.id === message.id);
  };
  const initialize = async () => {
    const reply = await call(
      rpc('initialize', { protocolVersion: '2025-06-18' }, 'init'),
    );
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return reply;
  };
  return { child, messages, waitFor, send, call, initialize };
};

const request = (port, options = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path ?? '/connect',
        method: options.method ?? 'GET',
        headers: {
          Origin: ORIGIN,
          Authorization: `Bearer ${KEY}`,
          ...options.headers,
        },
      },
      resolve,
    );
    req.on('error', reject);
    req.end(options.body && JSON.stringify(options.body));
  });

const getStatus = async (port, options) => {
  const res = await request(port, options);
  res.destroy();
  return res.statusCode;
};

const untilListening = async (port) => {
  for (let i = 0; i < 100; i++) {
    try {
      return await getStatus(port, { method: 'OPTIONS' });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('bridge did not listen');
};

/** Stands in for the page: answers each request with `respond(message)`. */
const connectPage = async (t, port, respond) => {
  const res = await request(port);
  assert.equal(res.statusCode, 200);
  t.after(() => res.destroy());
  const lines = readline.createInterface({ input: res });
  // The bridge exiting cuts the stream; readline passes the error on.
  res.on('error', () => undefined);
  lines.on('error', () => undefined);
  lines.on('line', async (line) => {
    if (!line) return;
    const { requestId, message } = JSON.parse(line);
    const result = respond(message);
    if (!result) return;
    const reply = await request(port, {
      method: 'POST',
      path: '/reply',
      body: { requestId, reply: { jsonrpc: '2.0', id: message.id, result } },
    });
    reply.resume();
  });
  return res;
};

const toolNames = (reply) => reply.result.tools.map((tool) => tool.name);

test('without a page it starts, offers get_status and says what is missing', async (t) => {
  const port = await getFreePort();
  const bridge = startBridge(t, port);
  const init = await bridge.initialize();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.capabilities.tools.listChanged, true);

  assert.deepEqual(toolNames(await bridge.call(rpc('tools/list', {}, 2))), [
    'get_status',
  ]);
  const status = await bridge.call(rpc('tools/call', { name: 'get_status' }, 3));
  assert.equal(status.result.isError, true);
  assert.match(status.result.content[0].text, /not connected/);
});

test('it relays requests to the page and announces the new tools', async (t) => {
  const port = await getFreePort();
  const bridge = startBridge(t, port);
  await bridge.initialize();
  await bridge.call(rpc('ping', {}, 'sync'));
  await untilListening(port);
  await connectPage(t, port, (message) => ({ echoed: message.params }));

  await bridge.waitFor((m) => m.method === 'notifications/tools/list_changed');
  const [a, b] = await Promise.all([
    bridge.call(rpc('tools/call', { name: 'a' }, 'a')),
    bridge.call(rpc('tools/call', { name: 'b' }, 'b')),
  ]);
  assert.deepEqual(a.result, { echoed: { name: 'a' } });
  assert.deepEqual(b.result, { echoed: { name: 'b' } });
});

test('a page that leaves mid-call gives an unknown outcome, not a failure', async (t) => {
  const port = await getFreePort();
  const bridge = startBridge(t, port);
  await bridge.initialize();
  await untilListening(port);
  const page = await connectPage(t, port, () => {
    page.destroy();
    return undefined;
  });
  const reply = await bridge.call(rpc('tools/call', { name: 'create_task' }, 1));
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /may or may not/);
});

test('it refuses other origins, hosts and keys, and a second page', async (t) => {
  const port = await getFreePort();
  startBridge(t, port);
  await untilListening(port);

  assert.equal(
    await getStatus(port, { headers: { Origin: 'https://evil.example' } }),
    403,
  );
  assert.equal(await getStatus(port, { headers: { Host: 'evil.example' } }), 403);
  assert.equal(await getStatus(port, { headers: { Authorization: 'Bearer no' } }), 401);
  // A page must not be able to use the relay meant for other bridges.
  assert.equal(await getStatus(port, { method: 'POST', path: '/mcp', body: {} }), 404);

  const preflight = await request(port, { method: 'OPTIONS' });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], ORIGIN);

  await connectPage(t, port, () => undefined);
  assert.equal(await getStatus(port), 409);
});

test('a second session relays through the first and takes over when it ends', async (t) => {
  const port = await getFreePort();
  const first = startBridge(t, port);
  await untilListening(port);
  const second = startBridge(t, port, { SP_BRIDGE_PAGE_WAIT_MS: '5000' });
  await second.initialize();
  assert.deepEqual(toolNames(await second.call(rpc('tools/list', {}, 1))), [
    'get_status',
  ]);

  await connectPage(t, port, () => ({ from: 'page via first' }));
  const relayed = await second.call(rpc('tools/call', { name: 'get_status' }, 2));
  assert.deepEqual(relayed.result, { from: 'page via first' });
  await second.waitFor((m) => m.method === 'notifications/tools/list_changed');

  first.child.stdin.end();
  await new Promise((resolve) => first.child.on('exit', resolve));
  const pendingCall = second.call(rpc('tools/call', { name: 'get_status' }, 3));
  await untilListening(port);
  await connectPage(t, port, () => ({ from: 'page via second' }));
  assert.deepEqual((await pendingCall).result, { from: 'page via second' });
});

test('a session with another key is told so', async (t) => {
  const port = await getFreePort();
  startBridge(t, port);
  await untilListening(port);
  const other = startBridge(t, port, { SP_ACCESS_KEY: 'old' });
  const reply = await other.call(rpc('tools/call', { name: 'get_status' }, 1));
  assert.match(reply.result.content[0].text, /different access key/);
});

test('it does not start without a key and an origin', async (t) => {
  const bridge = startBridge(t, await getFreePort(), { SP_ACCESS_KEY: '' });
  const code = await new Promise((resolve) => bridge.child.on('exit', resolve));
  assert.equal(code, 1);
});
