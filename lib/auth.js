import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  clearSession,
  clientFromSession,
  DitushuClient,
  loadSession,
  normalizeBaseUrl,
  normalizeSiteUrl,
  saveSession,
} from './client.js';
import { DitushuError, InputError } from './errors.js';
import { escapeHtml } from './util.js';

const LOGIN_TIMEOUT_MS = 180000;
const BODY_LIMIT = 64 * 1024;

function resolveSiteUrl(baseUrl, siteUrl, config) {
  if (siteUrl) return normalizeSiteUrl(siteUrl, baseUrl);
  const configuredBase = config?.baseUrl ? normalizeBaseUrl(config.baseUrl) : undefined;
  if (configuredBase === baseUrl && config?.siteUrl) return normalizeSiteUrl(config.siteUrl, baseUrl);
  return baseUrl;
}

export function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function loginWithPassword(ctx, options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl || options.config?.baseUrl || 'https://www.ditushu.com');
  const email = String(options.email ?? '').trim();
  const password = String(options.password ?? '');
  if (!email || !password) throw new InputError('请输入地图书账号（邮箱或手机号）和密码。');
  const siteUrl = resolveSiteUrl(baseUrl, options.siteUrl, options.config);
  const client = new DitushuClient({ baseUrl });
  const user = await client.loginWithPassword(email, password);
  const session = {
    baseUrl,
    siteUrl,
    cookies: client.cookieObject,
    user,
  };
  await saveSession(ctx, session);
  return session;
}

function loginPage({ token, baseUrl, siteUrl, nonce, timeoutMs, error, values }) {
  const action = `/login/${encodeURIComponent(token)}`;
  const baseHost = (() => { try { return new URL(baseUrl).host; } catch { return baseUrl; } })();
  const siteHost = (() => { try { return new URL(siteUrl || baseUrl).host; } catch { return baseHost; } })();
  const minutes = Math.max(1, Math.ceil((Number(timeoutMs) || LOGIN_TIMEOUT_MS) / 60000));
  const message = error
    ? `<div class="error" role="alert">${escapeHtml(error)}</div>`
    : '';
  const email = escapeHtml(values?.email || '');
  const emailFocus = error ? '' : 'autofocus';
  const passwordFocus = error ? 'autofocus' : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · 地图书数据发布</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3eee5;color:#2d2a24;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif}
.shell{width:min(440px,calc(100vw - 32px));background:#fffdf8;border:1px solid #e3d8c6;border-radius:18px;box-shadow:0 18px 50px rgba(87,58,34,.14);overflow:hidden}
.bar{height:6px;background:linear-gradient(90deg,#9e2f25,#c86b3c 55%,#d9a441)}
main{padding:30px 30px 24px}
.mark{display:flex;align-items:center;gap:12px;margin-bottom:18px}
.mark .seal{width:42px;height:42px;border-radius:11px;background:#9e2f25;color:#f8efe0;display:grid;place-items:center;font-size:22px;font-weight:700}
h1{font-size:21px;margin:0 0 4px;letter-spacing:.02em}
.sub{font-size:13px;color:#625443;margin:0;line-height:1.6}
form{display:grid;gap:14px;margin-top:22px}
label{display:grid;gap:6px;font-size:13px;color:#564b3d}
input{width:100%;height:42px;border:1px solid #9f8e76;border-radius:9px;padding:0 12px;font:inherit;background:#fff;color:#2d2a24;outline:none}
input:focus{border-color:#9e2f25;box-shadow:0 0 0 3px rgba(158,47,37,.12)}
button{height:44px;border:0;border-radius:9px;background:#9e2f25;color:#fff;font:inherit;font-weight:700;cursor:pointer}
button:hover{background:#84261e}
button:disabled{background:#a65b53;cursor:wait}
.hint{font-size:12px;line-height:1.75;color:#5f5140;background:#f7f0e5;border:1px solid #ecdcc5;border-radius:9px;padding:10px 12px}
.hint strong{color:#3f3529}
.error{font-size:13px;line-height:1.6;color:#8c1d18;background:#fff0ed;border:1px solid #f0c5bd;border-radius:9px;padding:10px 12px;margin-bottom:10px}
.foot{margin-top:18px;padding-top:14px;border-top:1px dashed #e3d8c6;font-size:12px;color:#6b5c48;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
a{color:#8c211b;text-decoration:underline;text-underline-offset:2px}
.sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
</style>
</head>
<body>
<div class="shell">
  <div class="bar"></div>
  <main>
    <div class="mark"><div class="seal" aria-hidden="true">图</div><div><h1>登录地图书</h1><p class="sub">由 DeepSeek Harness 地图书插件在本机临时创建，用于完成本次账号登录。</p></div></div>
    ${message}
    <div class="hint">登录请求只会发送到 <strong>${escapeHtml(baseHost)}</strong>。密码只用于本次登录，不会保存。页面将在约 ${minutes} 分钟后失效。</div>
    <form method="post" action="${action}" autocomplete="on">
      <label>邮箱或手机号
        <input name="email" type="text" autocomplete="username" value="${email}" required maxlength="64" ${emailFocus}>
      </label>
      <label>密码
        <input name="password" type="password" autocomplete="current-password" required maxlength="32" ${passwordFocus}>
      </label>
      <button type="submit" id="login-button">登录</button>
    </form>
    <div class="sr" id="login-state" role="status" aria-live="polite"></div>
    <div class="foot">
      <span>地图书 · 人文结构化知识数据</span>
      <a href="${escapeHtml(siteUrl || baseUrl)}" target="_blank" rel="noreferrer noopener">访问地图书网站（${escapeHtml(siteHost)}）</a>
    </div>
  </main>
</div>
<script nonce="${escapeHtml(nonce)}">
(function () {
  var form = document.querySelector('form');
  var button = document.getElementById('login-button');
  var state = document.getElementById('login-state');
  if (!form || !button) return;
  form.addEventListener('submit', function (event) {
    if (button.disabled) { event.preventDefault(); return; }
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = '正在登录…';
    if (state) state.textContent = '正在登录，请稍候。';
  });
})();
</script>
</body>
</html>`;
}

function successPage({ user, siteUrl }) {
  const site = escapeHtml(siteUrl || 'https://www.ditushu.com');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录成功 · 地图书数据发布</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3eee5;color:#2d2a24;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif}
.card{width:min(440px,calc(100vw - 32px));background:#fffdf8;border:1px solid #e3d8c6;border-radius:18px;box-shadow:0 18px 50px rgba(87,58,34,.14);padding:32px}
.seal{width:52px;height:52px;border-radius:14px;background:#2f5d50;color:#f8efe0;display:grid;place-items:center;font-size:28px;margin-bottom:18px}
h1{font-size:22px;margin:0 0 8px}
p{font-size:14px;line-height:1.8;color:#6b5c48;margin:0 0 10px}
a{color:#9e2f25}
</style>
</head>
<body>
<div class="card">
  <div class="seal" aria-hidden="true">✓</div>
  <h1>登录成功</h1>
  <p>已登录地图书账号：<strong>${escapeHtml(user?.username || user?.email || '地图书账号')}</strong></p>
  <p>现在可以关闭这个页面，回到 DeepSeek Harness。在对话里直接说“把这些文件发布到地图书”，并附上文件路径即可开始。</p>
  <p><a href="${site}" target="_blank" rel="noreferrer noopener">打开地图书网站</a></p>
</div>
</body>
</html>`;
}

function abortError(message = '登录已取消') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        const error = new Error('请求体过大');
        error.statusCode = 413;
        reject(error);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function parseFormBody(body, contentType) {
  if (String(contentType || '').includes('application/json')) {
    try {
      const data = JSON.parse(body);
      return { email: String(data.email ?? ''), password: String(data.password ?? '') };
    } catch {
      return { email: '', password: '' };
    }
  }
  const params = new URLSearchParams(body);
  return { email: String(params.get('email') ?? ''), password: String(params.get('password') ?? '') };
}

/**
 * Start a loopback-only browser login flow. The returned flow exposes its URL
 * immediately; callers can await wait() in the foreground or inside a job.
 */
export async function createBrowserLoginFlow(ctx, options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl || options.config?.baseUrl || 'https://www.ditushu.com');
  const siteUrl = resolveSiteUrl(baseUrl, options.siteUrl, options.config);
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || LOGIN_TIMEOUT_MS, 30000), 15 * 60 * 1000);
  const token = randomBytes(24).toString('hex');
  let settled = false;
  let resolveDone;
  let rejectDone;
  let timer;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => {});
  const server = http.createServer(async (request, response) => {
    const address = request.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('Only loopback access is allowed');
      return;
    }
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (url.pathname !== `/login/${token}`) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('Not found');
      return;
    }
    const nonce = randomBytes(16).toString('base64');
    const send = (status, html) => {
      response.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Connection': 'close',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'`,
      });
      response.end(html);
    };
    if (request.method === 'GET') {
      send(200, loginPage({ token, baseUrl, siteUrl, nonce, timeoutMs }));
      return;
    }
    if (request.method !== 'POST') {
      send(405, 'Method not allowed');
      return;
    }
    let submittedEmail = '';
    try {
      const body = await readBody(request);
      const { email, password } = parseFormBody(body, request.headers['content-type']);
      submittedEmail = email;
      if (!email || !password) {
        send(400, loginPage({ token, baseUrl, siteUrl, nonce, timeoutMs, error: '请输入邮箱或手机号和密码。', values: { email } }));
        return;
      }
      const client = new DitushuClient({ baseUrl });
      const user = await client.loginWithPassword(email, password);
      const session = { baseUrl, siteUrl, cookies: client.cookieObject, user };
      await saveSession(ctx, session);
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolveDone(session);
      };
      response.once('finish', finish);
      response.once('close', finish);
      send(200, successPage({ user, siteUrl }));
      return;
    } catch (error) {
      const status = error?.status === 400 ? 400 : 500;
      const message = error instanceof DitushuError
        ? error.message
        : (error?.message ? `登录失败：${error.message}` : '登录失败，请稍后重试。');
      try {
        send(status, loginPage({ token, baseUrl, siteUrl, nonce, timeoutMs, error: message, values: { email: submittedEmail } }));
      } catch {
        // The browser may already have closed the connection.
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/login/${token}`;

  const close = () => {
    if (timer) clearTimeout(timer);
    if (!settled) {
      settled = true;
      rejectDone(abortError());
    }
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  };

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectDone(new InputError(`浏览器登录超时（${Math.round(timeoutMs / 1000)} 秒）。请重新调用 ditushu_login。`));
    server.close();
  }, timeoutMs);
  timer.unref?.();

  return {
    url,
    baseUrl,
    siteUrl,
    timeoutMs,
    done,
    close,
    async wait(signal) {
      try {
        return await new Promise((resolve, reject) => {
          const onAbort = () => reject(abortError());
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          done.then(
            (value) => {
              signal?.removeEventListener('abort', onAbort);
              resolve(value);
            },
            (error) => {
              signal?.removeEventListener('abort', onAbort);
              reject(error);
            },
          );
        });
      } finally {
        await close();
      }
    },
  };
}

export async function currentSessionStatus(ctx, options = {}) {
  const session = await loadSession(ctx);
  if (!session) return { loggedIn: false };
  try {
    const client = new DitushuClient({ baseUrl: options.baseUrl || session.baseUrl, cookies: session.cookies });
    const user = await client.fetchUser();
    return { loggedIn: true, session: { ...session, user }, user };
  } catch (error) {
    if (error instanceof DitushuError) {
      return { loggedIn: false, expired: true, error: error.message };
    }
    throw error;
  }
}

export async function logout(ctx) {
  let removed = false;
  const session = await loadSession(ctx);
  if (session) {
    try {
      const client = new DitushuClient({ baseUrl: session.baseUrl, cookies: session.cookies });
      await client.logout();
    } catch {
      // Local credentials are cleared regardless of remote availability.
    }
  }
  await clearSession(ctx);
  removed = true;
  return { removed };
}

export { clientFromSession, loadSession };
