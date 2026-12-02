const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const jwt = require('jsonwebtoken');
const { WebSocket, WebSocketServer } = require('ws');

const secret = 'comms-realtime-test-secret';

function once(emitter, event, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    emitter.once(event, (...args) => { clearTimeout(timer); resolve(args); });
    emitter.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startComms(aiUrl, decision = { allowed: true, status: 200 }, delayMs = 0, sessionDecision = () => ({ status: 200 }), trialEnv = {}) {
  const authority = http.createServer((req, res) => {
    if (req.url === '/api/users/verify') {
      assert.match(req.headers.authorization, /^Bearer /);
      const result = sessionDecision(req);
      req.resume();
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    assert.equal(req.headers['x-guaji-internal-auth'], 'comms-access-test-secret');
    req.resume();
    setTimeout(() => {
      res.writeHead(decision.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(decision));
    }, delayMs);
  }).listen(0, '127.0.0.1');
  await once(authority, 'listening');
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/index.js')], {
    env: { ...process.env, PORT: String(port), JWT_SECRET: secret, AI_SERVICE_WS_URL: aiUrl, INTERNAL_AUTH_SECRET: 'comms-access-test-secret', USER_SERVICE_URL: `http://127.0.0.1:${authority.address().port}`, AUDIO_FLASH_WS_URL: '', ...trialEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Comms did not start: ${output}`)), 5000);
    const read = (chunk) => {
      output += chunk.toString();
      if (output.includes('HTTP and WebSocket server listening')) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => reject(new Error(`Comms exited early (${code}): ${output}`)));
  });
  await ready;
  return { port, child, stop: () => { child.kill('SIGTERM'); authority.close(); authority.closeAllConnections(); } };
}

test('immediate session handshake survives slow authorization', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  const received = new Promise(resolve => aiWss.on('connection', socket => {
    socket.on('message', data => resolve(JSON.parse(data.toString())));
  }));
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`, { allowed: true, status: 200 }, 250);
  let client;
  try {
    client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=early&scenario=test`);
    await once(client, 'open');
    client.send(JSON.stringify({ type: 'session_start', welcomeMuted: false }));
    const message = await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error('handshake lost')), 3000))]);
    assert.equal(message.type, 'session_start');
    assert.equal(message.welcomeMuted, false);
    assert.equal(message.userId, 'quality-user');
  } finally {
    if (client) client.terminate();
    for (const socket of aiWss.clients) socket.terminate();
    comms.stop();
    await new Promise(resolve => aiWss.close(() => aiHttp.close(resolve)));
  }
});

function ticket(type = 'realtime_ticket') {
  return jwt.sign({ id: 'quality-user', type }, secret, { algorithm: 'HS256', expiresIn: '60s' });
}

test('trial fallback confirms the serving provider and flushes the held learner input only to Omni', async () => {
  const { FIRST_PARTY_CLIENT_ID } = require('../src/audioTrial');
  const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
  const dir = mkdtempSync(path.join(require('node:os').tmpdir(), 'audio-trial-test-'));
  const events = path.join(dir, 'events.jsonl');
  const servers = [];
  const messages = { audio: [], omni: [] };
  const upstreams = {};
  for (const variant of ['audio', 'omni']) {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await once(server, 'listening');
    server.on('connection', (socket, request) => {
      assert.equal(request.headers['x-guaji-internal-auth'], 'comms-access-test-secret');
      upstreams[variant] = new URL(request.url, 'ws://localhost').searchParams;
      socket.on('message', data => {
        const frame = JSON.parse(data);
        messages[variant].push(frame.type);
        if (frame.type === 'user_audio_complete') socket.send(JSON.stringify({ type: 'user_audio_received', payload: { input_id: '1' } }));
      });
      setTimeout(() => socket.send(JSON.stringify(variant === 'audio'
        ? { type: 'error', payload: { code: 'dashscope_connection_failed', retryable: true } }
        : { type: 'connection_established', payload: {} })), 30);
    });
  }
  const localUrl = server => `ws://127.0.0.1:${server.address().port}/stream`;
  const comms = await startComms(localUrl(servers[1]), undefined, 0, undefined, {
    AUDIO_FLASH_WS_URL: localUrl(servers[0]), AUDIO_FLASH_ALLOW_OVERRIDE: 'true', AUDIO_TRIAL_EVENTS_PATH: events,
  });
  const signed = jwt.sign({ id: 'actual-user', type: 'realtime_ticket', client_id: FIRST_PARTY_CLIENT_ID }, secret, { expiresIn: '1m' });
  const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${signed}&sessionId=trial&scenario=Cafe&voice=Arda&audio_voice=xunanchuan_v3.1&audio_trial=audio&user_id=wrong`);
  const frames = [];
  client.on('message', bytes => frames.push(JSON.parse(bytes)));
  try {
    await once(client, 'open');
    client.send(JSON.stringify({ type: 'session_start', userId: 'wrong' }));
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missing provider readiness')), 3000);
      client.on('message', bytes => {
        if (JSON.parse(bytes).type === 'connection_established') { clearTimeout(timer); resolve(); }
      });
    });
    await ready;
    assert.equal(frames.filter(f => f.type === 'audio_trial_route').at(-1).payload.variant, 'omni');
    assert.equal(upstreams.audio.get('audio_voice'), 'xunanchuan_v3.1');
    assert.equal(upstreams.omni.get('voice'), 'Arda');
    assert.equal(upstreams.omni.has('audio_voice'), false);
    assert.equal(upstreams.omni.get('trial_assignment'), 'fallback');
    assert.equal(upstreams.audio.get('trial_session_key'), upstreams.omni.get('trial_session_key'));
    const ack = once(client, 'message');
    client.send(JSON.stringify({ type: 'user_audio_complete' }));
    await ack;
    client.send(JSON.stringify({ type: 'interrupt', trial_cut_id: 'cut-1' }));
    client.send(JSON.stringify({ type: 'audio_trial_cut', payload: { cut_id: 'cut-1', interrupt_ms: 12 } }));
    const closed = once(client, 'close');
    client.close();
    await closed;
    let rows;
    for (let i = 0; i < 100; i++) {
      rows = readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
      if (rows.some(row => row.event === 'session_end')) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(messages.audio, []);
    assert.deepEqual(messages.omni, ['session_start', 'user_audio_complete', 'interrupt']);
    assert.deepEqual(rows.map(row => row.event), ['session_open', 'activity', 'interrupt', 'session_end']);
    assert.equal(rows[2].interrupt_ms, 12);
    assert.equal(new Set(rows.map(row => row.session_key)).size, 1);
    assert.ok(rows.every(row => row.variant === 'omni' && row.assignment === 'fallback' && row.participant_key.length === 64));
  } finally {
    client.terminate();
    comms.stop();
    await Promise.all(servers.map(server => { for (const socket of server.clients) socket.terminate(); return new Promise(resolve => server.close(resolve)); }));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a late Audio close leaves the stalled Omni fallback handshake timeout active', async () => {
  const { FIRST_PARTY_CLIENT_ID } = require('../src/audioTrial');
  const audio = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(audio, 'listening');
  audio.on('connection', ws => ws.send(JSON.stringify({ type: 'error', payload: { code: 'dashscope_connection_failed' } })));
  const omni = http.createServer();
  let handshake;
  omni.on('upgrade', (req, socket) => { handshake = socket; });
  omni.listen(0, '127.0.0.1');
  await once(omni, 'listening');
  const serverUrl = server => `ws://127.0.0.1:${server.address().port}/stream`;
  const comms = await startComms(serverUrl(omni), undefined, 0, undefined,
    { AUDIO_FLASH_WS_URL: serverUrl(audio), AUDIO_FLASH_ALLOW_OVERRIDE: 'true' });
  const signed = jwt.sign({ id: 'trial-user', type: 'realtime_ticket', client_id: FIRST_PARTY_CLIENT_ID }, secret, { expiresIn: '1m' });
  const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${signed}&sessionId=timeout&scenario=Cafe&audio_trial=audio`);
  const frames = [];
  client.on('message', bytes => frames.push(JSON.parse(bytes)));
  try {
    const [code] = await once(client, 'close', 22000);
    assert.ok(handshake);
    assert.equal(code, 1011);
    assert.ok(frames.some(frame => frame.type === 'error' && frame.message?.includes('connection timeout')));
  } finally {
    client.terminate();
    comms.stop();
    handshake?.destroy();
    await Promise.all([new Promise(resolve => audio.close(resolve)), new Promise(resolve => omni.close(resolve))]);
  }
});

test('browser session survives admission-ticket expiry and still enforces revocation', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  const received = [];
  const checkedTokens = [];
  let revoked = false;
  let upstreams = 0;
  let upstreamAuthorization;
  aiWss.on('connection', (socket, request) => {
    upstreams += 1;
    upstreamAuthorization = request.headers.authorization;
    socket.on('message', message => received.push(message.toString()));
  });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  const browserToken = jwt.sign({ id: 'quality-user', sid: 'browser-session', type: 'access' }, secret,
    { issuer: 'oral-app', audience: 'oral-app-users', expiresIn: '1h' });
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`, undefined, 0, req => {
    assert.equal(req.headers['content-type'], 'application/json');
    const raw = req.headers.authorization.slice(7);
    checkedTokens.push(raw);
    try { jwt.verify(raw, secret); }
    catch { return { status: 401, code: 'authorization_unavailable' }; }
    return revoked ? { status: 401, code: 'SESSION_REVOKED' } : { status: 200 };
  });
  let client, expiredAttempt;
  try {
    // Issue after server readiness so cold CI startup cannot consume its TTL.
    const shortTicket = jwt.sign({ id: 'quality-user', sid: 'browser-session', type: 'realtime_ticket' }, secret,
      { expiresIn: '3s' });
    const connected = once(aiWss, 'connection');
    const address = `ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(shortTicket)}&sessionId=durable-browser&mode=daily_qa`;
    client = new WebSocket(address, { headers: { Cookie: `accessToken=${browserToken}` } });
    const errors = [];
    client.on('message', message => { const frame = JSON.parse(message.toString()); if (frame.type === 'error') errors.push(frame); });
    await once(client, 'open');
    await connected;
    // Cross the real ticket expiry and a real 10-second session heartbeat.
    await new Promise(resolve => setTimeout(resolve, 11000));
    assert.equal(client.readyState, WebSocket.OPEN);
    assert.deepEqual(errors, []);
    client.send(JSON.stringify({ type: 'user_text', text: 'synthetic post-expiry message' }));
    const deadline = Date.now() + 2000;
    while (!received.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(received.length, 1);
    assert.equal(upstreams, 1);
    assert.equal(upstreamAuthorization, `Bearer ${browserToken}`);
    assert.equal(jwt.verify(upstreamAuthorization.slice(7), secret, {
      algorithms: ['HS256'], issuer: 'oral-app', audience: 'oral-app-users',
      clockTimestamp: Math.floor(Date.now() / 1000) + 180,
    }).sid, 'browser-session');
    assert.ok(checkedTokens.length >= 3);
    assert.ok(checkedTokens.every(value => value === browserToken));

    // A live browser cookie does not make an expired admission ticket reusable.
    expiredAttempt = new WebSocket(address, { headers: { Cookie: `accessToken=${browserToken}` } });
    const denied = once(expiredAttempt, 'message');
    const rejectedClose = once(expiredAttempt, 'close');
    assert.equal(JSON.parse((await denied)[0]).payload.code, 'authentication_required');
    assert.equal((await rejectedClose)[0], 1008);
    assert.equal(upstreams, 1);

    revoked = true;
    const denial = once(client, 'message');
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'user_text', text: 'must never reach AI after revocation' }));
    assert.equal(JSON.parse((await denial)[0]).payload.code, 'SESSION_REVOKED');
    assert.equal((await closed)[0], 4003);
    assert.equal(received.length, 1);
  } finally {
    client?.terminate(); expiredAttempt?.terminate();
    for (const socket of aiWss.clients) socket.terminate();
    comms.stop();
    await new Promise(resolve => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('revoked browser cannot forward another message or reconnect', async () => {
  let revoked = false;
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  const received = [];
  aiWss.on('connection', socket => socket.on('message', msg => received.push(msg.toString())));
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`, undefined, 0,
    () => revoked ? { status: 401, code: 'SESSION_REVOKED' } : { status: 200 });
  const token = jwt.sign({ id: 'quality-user', sid: 'browser-session', type: 'access' }, secret, { expiresIn: '60s' });
  const address = `ws://127.0.0.1:${comms.port}/ws/comms?token=${token}&sessionId=browser&scenario=test`;
  let client, again;
  try {
    client = new WebSocket(address);
    const connected = once(aiWss, 'connection');
    await once(client, 'open');
    await connected;
    revoked = true;
    const closed = once(client, 'close');
    const error = once(client, 'message');
    client.send(JSON.stringify({ type: 'user_text', text: 'must never reach AI' }));
    assert.equal(JSON.parse((await error)[0]).payload.code, 'SESSION_REVOKED');
    assert.equal((await closed)[0], 4003);
    assert.deepEqual(received, []);
    again = new WebSocket(address);
    const denied = once(again, 'message');
    assert.equal(JSON.parse((await denied)[0]).payload.code, 'SESSION_REVOKED');
  } finally {
    client?.terminate(); again?.terminate();
    for (const socket of aiWss.clients) socket.terminate();
    comms.stop();
    await new Promise(resolve => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('locked scene, authorization outage, and unknown mode never open upstream AI', async () => {
  for (const decision of [
    { allowed: false, status: 403, reason: 'scene_locked' },
    { allowed: false, status: 503, reason: 'authorization_unavailable' },
    { allowed: true, status: 200 },
  ]) {
    const aiHttp = http.createServer();
    const aiWss = new WebSocketServer({ server: aiHttp });
    let upstreams = 0;
    aiWss.on('connection', () => upstreams++);
    aiHttp.listen(0, '127.0.0.1');
    await once(aiHttp, 'listening');
    const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`, decision);
    try {
      const mode = decision.allowed ? '&mode=magic_repetition' : '';
      const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=denial&scenario=fourth${mode}`);
      const message = once(client, 'message');
      const closed = once(client, 'close');
      const [frame] = await message;
      const error = JSON.parse(frame).payload;
      assert.equal(error.status, decision.allowed ? 403 : decision.status);
      assert.equal(error.code, decision.allowed ? 'mode_invalid' : decision.reason);
      assert.equal((await closed)[0], decision.status === 503 ? 1011 : 1008);
      assert.equal(upstreams, 0);
    } finally {
      comms.stop();
      await new Promise(resolve => aiWss.close(() => aiHttp.close(resolve)));
    }
  }
});

test('realtime ticket handshake, event forwarding, binary audio, invalid mode, and reconnect', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  const aiConnections = [];
  const aiMessages = [];
  aiWss.on('connection', (socket, request) => {
    aiConnections.push({ socket, request });
    socket.on('message', (message) => aiMessages.push(JSON.parse(message.toString())));
    socket.send(JSON.stringify({ type: 'connection_established', payload: { sessionId: 'session-1' } }));
  });
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`);
  try {
    const connect = (mode = '') => new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=session-1&mode=${mode}&voice=Tina`);
    const client = connect();
    await once(client, 'open');
    const [event] = await once(client, 'message');
    assert.deepEqual(JSON.parse(event.toString()), { type: 'connection_established', payload: { sessionId: 'session-1' } });
    assert.equal(new URL(aiConnections[0].request.url, 'ws://localhost').searchParams.has('mode'), false);
    assert.equal(aiConnections[0].request.headers['x-guaji-internal-auth'], undefined);
    const forwardedToken = aiConnections[0].request.headers.authorization.slice('Bearer '.length);
    assert.notEqual(forwardedToken, ticket());
    assert.deepEqual(jwt.verify(forwardedToken, secret, {
      algorithms: ['HS256'],
      issuer: 'oral-app',
      audience: 'oral-app-users',
    }).type, 'access');
    client.send(JSON.stringify({ type: 'session_start', userId: 'attacker', token: 'leak-me' }));
    while (!aiMessages.length) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(aiMessages[0].userId, 'quality-user');
    assert.equal('token' in aiMessages[0], false);
    client.send(Buffer.from([1, 2, 3]));
    while (aiMessages.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(aiMessages[1].type, 'audio_stream');
    assert.equal(aiMessages[1].payload.audio, Buffer.from([1, 2, 3]).toString('base64'));
    aiConnections[0].socket.send(JSON.stringify({
      type: 'audio_response',
      responseId: 'response-1',
      payload: Buffer.from([4, 5]).toString('base64'),
    }));
    const [audio, isBinary] = await once(client, 'message');
    assert.equal(isBinary, true);
    const packet = Buffer.from(audio);
    assert.deepEqual(packet.subarray(0, 4), Buffer.from([0x47, 0x4a, 0x01, 10]));
    assert.equal(packet.subarray(4, 14).toString(), 'response-1');
    assert.deepEqual(packet.subarray(14), Buffer.from([4, 5]));
    client.close();
    await once(client, 'close');

    const reconnected = connect('quick_experience');
    await once(reconnected, 'open');
    const [reconnectEvent] = await once(reconnected, 'message');
    assert.equal(JSON.parse(reconnectEvent.toString()).type, 'connection_established');
    assert.equal(new URL(aiConnections[1].request.url, 'ws://localhost').searchParams.get('mode'), 'quick_experience');
    reconnected.close();
  } finally {
    comms.stop();
    await new Promise((resolve) => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('realtime endpoint rejects a non-realtime token', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`);
  try {
    const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket('access'))}&sessionId=session-2`);
    const [code] = await once(client, 'close');
    assert.equal(code, 1008);
  } finally {
    comms.stop();
    await new Promise((resolve) => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('unexpected upstream close closes the browser once with a retryable code', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  let upstream;
  aiWss.on('connection', (socket) => {
    upstream = socket;
    socket.send(JSON.stringify({ type: 'connection_established' }));
  });
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`);
  try {
    const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=upstream-close`);
    await once(client, 'open');
    await once(client, 'message');

    let closeCount = 0;
    client.on('close', () => { closeCount += 1; });
    const closedEvent = once(client, 'message');
    const clientClosed = once(client, 'close');
    upstream.close(); // ws reports the no-status close as 1005 to comms.

    const [notification] = await closedEvent;
    assert.deepEqual(JSON.parse(notification.toString()), {
      type: 'connection_closed',
      payload: {
        code: 1005,
        reason: 'AI service connection closed',
        reconnectable: true,
      },
    });
    const [code] = await clientClosed;
    assert.equal(code, 1011);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closeCount, 1);
  } finally {
    comms.stop();
    await new Promise((resolve) => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('upstream stream timeout propagates as one retryable browser close', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  let upstream;
  aiWss.on('connection', (socket) => {
    upstream = socket;
    socket.send(JSON.stringify({ type: 'connection_established' }));
  });
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`);
  try {
    const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=stream-timeout`);
    await once(client, 'open');
    await once(client, 'message');

    const closedEvent = once(client, 'message');
    const clientClosed = once(client, 'close');
    upstream.close(1011, 'Response stream timeout');

    const [notification] = await closedEvent;
    const payload = JSON.parse(notification.toString());
    assert.equal(payload.type, 'connection_closed');
    assert.equal(payload.payload.code, 1011);
    assert.equal(payload.payload.reason, 'Response stream timeout');
    assert.equal(payload.payload.reconnectable, true);
    const [code] = await clientClosed;
    assert.equal(code, 1011);
  } finally {
    comms.stop();
    await new Promise((resolve) => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('upstream policy rejection remains non-retryable', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  aiWss.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'connection_established' }));
    setTimeout(() => socket.close(1008, 'Policy rejected'), 10);
  });
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`);
  try {
    const client = new WebSocket(`ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=policy-close`);
    await once(client, 'open');
    await once(client, 'message');
    const [notification] = await once(client, 'message');
    const payload = JSON.parse(notification.toString());
    assert.equal(payload.type, 'connection_closed');
    assert.equal(payload.payload.reconnectable, false);
    const [code] = await once(client, 'close');
    assert.equal(code, 1008);
  } finally {
    comms.stop();
    await new Promise((resolve) => aiWss.close(() => aiHttp.close(resolve)));
  }
});

test('new socket replaces the old user session and heartbeat gets one local pong', async () => {
  const aiHttp = http.createServer();
  const aiWss = new WebSocketServer({ server: aiHttp });
  aiHttp.listen(0, '127.0.0.1');
  await once(aiHttp, 'listening');
  const aiMessages = [];
  aiWss.on('connection', (socket) => {
    socket.on('message', (message) => aiMessages.push(JSON.parse(message.toString())));
    socket.send(JSON.stringify({ type: 'connection_established' }));
  });
  const comms = await startComms(`ws://127.0.0.1:${aiHttp.address().port}/stream`);
  try {
    const url = `ws://127.0.0.1:${comms.port}/api/v1/realtime?ticket=${encodeURIComponent(ticket())}&sessionId=single-session`;
    const first = new WebSocket(url);
    await once(first, 'open');
    await once(first, 'message');

    let firstCloseCount = 0;
    first.on('close', () => { firstCloseCount += 1; });
    const firstClosed = once(first, 'close');
    const second = new WebSocket(url);
    await once(second, 'open');
    await once(second, 'message');
    const [closeCode] = await firstClosed;
    assert.equal(closeCode, 4001);

    const beforeHeartbeat = aiMessages.length;
    second.send(JSON.stringify({ type: 'ping', timestamp: 1234, sequence: 9 }));
    const [pong] = await once(second, 'message');
    assert.deepEqual(JSON.parse(pong.toString()), { type: 'pong', timestamp: 1234, sequence: 9 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(aiMessages.length, beforeHeartbeat);
    assert.equal(firstCloseCount, 1);
    assert.equal(second.readyState, WebSocket.OPEN);
    second.close();
  } finally {
    comms.stop();
    await new Promise((resolve) => aiWss.close(() => aiHttp.close(resolve)));
  }
});
