import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBrowserLoginFlow, currentSessionStatus, logout } from '../lib/auth.js';
import { DitushuClient } from '../lib/client.js';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function makeJwt(payload) {
  return [
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify(payload)).toString('base64url'),
    'signature',
  ].join('.');
}

async function startMockDitushu() {
  const state = { cookies: '', csrf: '', loggedOut: false };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const cookie = req.headers.cookie || '';
    if (req.method === 'POST' && req.url === '/api/user/login/') {
      const data = JSON.parse(body || '{}');
      if (data.phone_or_email !== 'user@example.test' || data.password !== 'secret-pass') {
        json(res, 400, { detail: '账号或密码不正确' });
        return;
      }
      state.csrf = 'csrf-token-123';
      state.cookies = 'sessionid=session-abc; csrftoken=csrf-token-123';
      res.setHeader('Set-Cookie', [
        'sessionid=session-abc; Path=/; HttpOnly; SameSite=Lax',
        'csrftoken=csrf-token-123; Path=/; SameSite=Lax',
        'user=user-cookie; Path=/',
      ]);
      json(res, 200, null);
      return;
    }
    if (req.method === 'GET' && req.url === '/api/user/token/') {
      if (!cookie.includes('sessionid=session-abc') || state.loggedOut) {
        json(res, 401, { detail: '身份认证信息未提供。' });
        return;
      }
      json(res, 200, {
        token: makeJwt({
          user_id: 7,
          username: '测试用户',
          email: 'user@example.test',
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/author/7/owner/')) {
      if (!cookie.includes('sessionid=session-abc')) {
        json(res, 401, { detail: '身份认证信息未提供。' });
        return;
      }
      json(res, 200, { count: 1, next: null, previous: null, results: [{ id: 12, title: '测试知识库' }] });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/mapbook/') {
      if (!cookie.includes('sessionid=session-abc')) {
        json(res, 401, { detail: '身份认证信息未提供。' });
        return;
      }
      if (req.headers['x-csrftoken'] !== state.csrf) {
        json(res, 403, { detail: 'CSRF Failed: CSRF token missing or incorrect.' });
        return;
      }
      if (req.headers.origin !== `http://${req.headers.host}`) {
        json(res, 403, { detail: 'CSRF Failed: Referer checking failed - no Referer.' });
        return;
      }
      const data = JSON.parse(body || '{}');
      json(res, 201, { data: { id: 33, title: data.title } });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/slow/') {
      setTimeout(() => {
        try {
          json(res, 200, { ok: true });
        } catch {
          // The test aborts this request.
        }
      }, 1000);
      return;
    }
    if (req.method === 'GET' && req.url === '/api/user/logout/') {
      state.loggedOut = true;
      res.writeHead(200, {
        'Set-Cookie': ['sessionid=; Path=/; Max-Age=0', 'user=; Path=/; Max-Age=0'],
        'Content-Type': 'application/json',
      });
      res.end('{}');
      return;
    }
    json(res, 404, { detail: 'not found' });
  });
  const port = await listen(server);
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function makeCredentialCtx() {
  const records = new Map();
  return {
    records,
    credentials: {
      async readRecord(key) {
        return records.get(key);
      },
      async modifyRecord(key, mutate) {
        const current = records.get(key);
        const next = await mutate(current);
        if (next !== undefined) records.set(key, next);
        return next ?? current;
      },
      async deleteRecord(key) {
        records.delete(key);
      },
    },
  };
}

test('client login, authenticated list, and CSRF-protected create', async () => {
  const mock = await startMockDitushu();
  try {
    const client = new DitushuClient({ baseUrl: mock.baseUrl });
    const user = await client.loginWithPassword('user@example.test', 'secret-pass');
    assert.equal(user.id, 7);
    assert.equal(client.jar.get('sessionid'), 'session-abc');
    assert.equal(client.jar.get('csrftoken'), 'csrf-token-123');
    const books = await client.listOwnerBooks(7, 0, 10);
    assert.equal(books.count, 1);
    assert.equal(books.results[0].title, '测试知识库');
    const created = await client.createBook('本地测试');
    assert.equal(created.id, 33);
    assert.equal(created.title, '本地测试');
    const anonymous = new DitushuClient({ baseUrl: mock.baseUrl });
    await assert.rejects(
      () => anonymous.createBook('未登录'),
      /请重新调用 ditushu_login/u,
    );
  } finally {
    await new Promise((resolve) => {
      mock.server.close(resolve);
      mock.server.closeAllConnections?.();
    });
  }
});

test('browser login page completes an authenticating flow and saves the session', async () => {
  const mock = await startMockDitushu();
  const ctx = makeCredentialCtx();
  try {
    const flow = await createBrowserLoginFlow(ctx, {
      baseUrl: mock.baseUrl,
      siteUrl: 'https://ditushu.example',
      timeoutMs: 10000,
      config: {},
    });
    const page = await fetch(flow.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') || '', /form-action 'self'/u);
    const pageText = await page.text();
    assert.match(pageText, /登录地图书/u);
    assert.match(pageText, /name="email"/u);
    assert.match(pageText, /name="password"/u);

    const waiting = flow.wait();
    const response = await fetch(flow.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'user@example.test', password: 'secret-pass' }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /登录成功/u);
    const session = await waiting;
    assert.equal(session.user.id, 7);
    assert.equal(session.baseUrl, mock.baseUrl);
    assert.ok(ctx.records.has('ditushu-publish/session'));

    const status = await currentSessionStatus(ctx);
    assert.equal(status.loggedIn, true);
    assert.equal(status.user.id, 7);
    await logout(ctx);
    assert.equal(ctx.records.has('ditushu-publish/session'), false);
    assert.equal((await currentSessionStatus(ctx)).loggedIn, false);
  } finally {
    await new Promise((resolve) => {
      mock.server.close(resolve);
      mock.server.closeAllConnections?.();
    });
  }
});

test('an aborted request surfaces as an AbortError with the cancellation reason', async () => {
  const mock = await startMockDitushu();
  try {
    const client = new DitushuClient({ baseUrl: mock.baseUrl });
    const controller = new AbortController();
    const reason = new Error('测试中的取消原因');
    setTimeout(() => controller.abort(reason), 30);
    await assert.rejects(
      () => client.request('/api/slow/', { signal: controller.signal }),
      (error) => {
        assert.equal(error.name, 'AbortError');
        assert.equal(error.message, '测试中的取消原因');
        return true;
      },
    );
  } finally {
    await new Promise((resolve) => {
      mock.server.close(resolve);
      mock.server.closeAllConnections?.();
    });
  }
});

test('browser login reports a bad password without completing the flow', async () => {
  const mock = await startMockDitushu();
  const ctx = makeCredentialCtx();
  let flow;
  try {
    flow = await createBrowserLoginFlow(ctx, {
      baseUrl: mock.baseUrl,
      siteUrl: 'https://ditushu.example',
      timeoutMs: 10000,
      config: {},
    });
    const response = await fetch(flow.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'user@example.test', password: 'wrong-password' }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /账号或密码不正确/u);
    assert.equal(ctx.records.size, 0);
  } finally {
    await flow?.close();
    await new Promise((resolve) => {
      mock.server.close(resolve);
      mock.server.closeAllConnections?.();
    });
  }
});
