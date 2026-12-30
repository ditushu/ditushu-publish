import { DitushuError, SessionExpiredError, describeApiError, InputError } from './errors.js';

export const SESSION_RECORD_KEY = 'ditushu-publish/session';

export function normalizeBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new InputError('知识库服务地址不能为空。');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError(`知识库服务地址无效：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InputError('知识库服务地址必须使用 http 或 https。');
  }
  url.hash = '';
  url.search = '';
  let text = url.toString().replace(/\/+$/, '');
  return text;
}

export function normalizeSiteUrl(value, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

export class CookieJar {
  constructor(cookies = {}) {
    this.cookies = new Map();
    for (const [key, value] of Object.entries(cookies || {})) {
      if (typeof key === 'string' && typeof value === 'string') this.cookies.set(key, value);
    }
  }

  get(name) {
    return this.cookies.get(name);
  }

  set(name, value) {
    this.cookies.set(name, value);
  }

  delete(name) {
    this.cookies.delete(name);
  }

  absorb(headers) {
    const list = typeof headers?.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (headers?.get ? headers.get('set-cookie') : null);
    const lines = Array.isArray(list) ? list : (typeof list === 'string' ? splitSetCookie(list) : []);
    for (const line of lines) {
      const first = String(line).split(';')[0];
      const index = first.indexOf('=');
      if (index <= 0) continue;
      const name = first.slice(0, index).trim();
      const value = first.slice(index + 1).trim();
      if (!name) continue;
      if (value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  toJSON() {
    return Object.fromEntries(this.cookies.entries());
  }

  header() {
    return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
  }
}

function splitSetCookie(value) {
  const text = String(value);
  const parts = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === ',' && /^,\s*[^;,=\s]+=/.test(text.slice(index))) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length < 2) return null;
    const payload = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function looksLikeSessionFailure(data, text) {
  const detail = typeof data === 'object' && data !== null ? String(data.detail || '') : '';
  const haystack = `${detail} ${text || ''}`;
  return /身份认证信息未提供|未登录|登录状态|CSRF|Authentication credentials were not provided|not authenticated/i.test(haystack);
}

/**
 * Minimal Ditushu API client. It stores only cookies in memory; the caller
 * decides how to persist them.
 */
export class DitushuClient {
  constructor(options = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.jar = options.cookies instanceof CookieJar ? options.cookies : new CookieJar(options.cookies);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') throw new Error('当前运行环境不支持 fetch。');
  }

  get cookieObject() {
    return this.jar.toJSON();
  }

  async request(apiPath, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json', ...options.headers };
    if (this.jar.cookies.size > 0) headers.Cookie = this.jar.header();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrf = this.jar.get('csrftoken');
      if (csrf) {
        try {
          headers['X-CSRFToken'] = decodeURIComponent(csrf);
        } catch {
          headers['X-CSRFToken'] = csrf;
        }
      }
      // Django's CSRF protection checks the Origin (or Referer) on HTTPS
      // writes. A server-side client has no browser-provided headers, so send
      // the same-origin values a browser would send.
      try {
        const origin = new URL(this.baseUrl).origin;
        if (!headers.Origin) headers.Origin = origin;
        if (!headers.Referer) headers.Referer = `${origin}/`;
      } catch {
        // normalizeBaseUrl already validated the URL.
      }
    }
    let body = options.body;
    if (body !== undefined && body !== null && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof Buffer) && !(body instanceof Uint8Array)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const url = /^https?:\/\//i.test(apiPath) ? apiPath : `${this.baseUrl}${apiPath.startsWith('/') ? '' : '/'}${apiPath}`;
    const signal = options.signal;
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        const reason = signal.reason;
        const abort = new Error(reason?.message || (typeof reason === 'string' ? reason : error?.message) || '请求已取消');
        abort.name = 'AbortError';
        throw abort;
      }
      if (error?.name === 'AbortError') throw error;
      throw new DitushuError(`无法连接地图书服务器：${error?.message || error}`, { code: 'DITUSHU_NETWORK' });
    }
    this.jar.absorb(response.headers);
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      if (response.status === 401 || (response.status === 403 && looksLikeSessionFailure(data, text))) {
        const detail = describeApiError(data, `请求失败（HTTP ${response.status}）`);
        const message = /ditushu_login|重新登录|请重新/u.test(detail)
          ? detail
          : `${detail} 请重新调用 ditushu_login 登录后再试。`;
        throw new SessionExpiredError(message, { status: response.status, data });
      }
      throw new DitushuError(describeApiError(data, `地图书接口返回 HTTP ${response.status}`), {
        code: response.status === 403 ? 'DITUSHU_FORBIDDEN' : 'DITUSHU_API',
        status: response.status,
        data,
      });
    }
    if (response.status === 204) return { status: response.status, data: null, headers: response.headers };
    return { status: response.status, data, headers: response.headers };
  }

  async loginWithPassword(email, password) {
    if (!email || !password) throw new InputError('请输入地图书账号和密码。');
    const response = await this.request('/api/user/login/', {
      method: 'POST',
      body: { phone_or_email: email, password },
      signal: undefined,
    });
    if (response.status !== 200) throw new DitushuError('地图书登录失败。');
    return this.fetchUser();
  }

  async fetchUser() {
    const response = await this.request('/api/user/token/');
    const token = response.data?.token;
    if (!token) throw new SessionExpiredError('无法获取地图书用户信息，请重新登录。');
    const payload = decodeJwtPayload(token);
    if (!payload || !payload.user_id) throw new SessionExpiredError('地图书返回的用户凭证无法解析，请重新登录。');
    if (payload.exp && Number(payload.exp) * 1000 < Date.now()) {
      throw new SessionExpiredError('地图书登录凭证已过期，请重新登录。');
    }
    return {
      id: Number(payload.user_id),
      username: payload.username || payload.email || '',
      email: payload.email || payload.username || '',
      expiresAt: payload.exp ? Number(payload.exp) * 1000 : undefined,
    };
  }

  async logout() {
    try {
      await this.request('/api/user/logout/');
    } catch {
      // A missing/expired session should still let the local record be removed.
    }
    this.jar = new CookieJar();
  }

  async listOwnerBooks(userId, offset = 0, limit = 20) {
    const response = await this.request(`/api/author/${encodeURIComponent(userId)}/owner/?offset=${offset}&limit=${limit}`);
    return response.data;
  }

  async listPrivateBooks(userId, offset = 0, limit = 20) {
    const response = await this.request(`/api/author/${encodeURIComponent(userId)}/private/?offset=${offset}&limit=${limit}`);
    return response.data;
  }

  async listMemberBooks(userId, offset = 0, limit = 20) {
    const response = await this.request(`/api/author/${encodeURIComponent(userId)}/member/?offset=${offset}&limit=${limit}`);
    return response.data;
  }

  async createBook(title) {
    const response = await this.request('/api/mapbook/', { method: 'POST', body: { title } });
    return response.data?.data ?? response.data;
  }

  async updateBook(bookId, data) {
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/`, { method: 'PATCH', body: data });
    return response.data;
  }

  async getBook(bookId, version = 'draft') {
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/?version=${encodeURIComponent(version)}`);
    return response.data;
  }

  async updateStructure(bookId, structure) {
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/structure/draft/`, {
      method: 'POST',
      body: structure,
    });
    return response.data;
  }

  async insertDocument(bookId, tableId, document, options = {}) {
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/storage/draft/${encodeURIComponent(tableId)}/`, {
      method: 'POST',
      body: document,
      signal: options.signal,
    });
    return response.data;
  }

  async getDocument(bookId, tableId, documentId, options = {}) {
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/storage/draft/${encodeURIComponent(tableId)}/${encodeURIComponent(documentId)}/`, {
      signal: options.signal,
    });
    return response.data;
  }

  async batchImport(bookId, tableId, documents, cover = true, options = {}) {
    const form = new FormData();
    form.append('file', new Blob([JSON.stringify(documents)], { type: 'application/json; charset=utf-8' }), 'ditushu-data.json');
    form.append('table', tableId);
    form.append('cover', cover ? 'true' : 'false');
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 900_000);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/import/`, {
      method: 'POST',
      body: form,
      signal,
    });
    return response.data;
  }

  async publishVersion(bookId, version, desc) {
    const response = await this.request(`/api/mapbook/${encodeURIComponent(bookId)}/public/`, {
      method: 'POST',
      body: { version, desc },
    });
    return response.data;
  }
}

export async function loadSession(ctx) {
  const credentials = ctx.credentials ?? ctx.get?.('credentials');
  if (!credentials) return null;
  const record = await credentials.readRecord(SESSION_RECORD_KEY);
  if (!record || record.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') return null;
  const session = record.payload;
  if (!session.baseUrl || !session.cookies || !session.user?.id) return null;
  return session;
}

export async function saveSession(ctx, session) {
  const credentials = ctx.credentials ?? ctx.get?.('credentials');
  if (!credentials) throw new DitushuError('当前环境缺少凭据存储服务，无法保存登录状态。');
  await credentials.modifyRecord(SESSION_RECORD_KEY, async () => ({
    kind: 'grant',
    payload: {
      baseUrl: session.baseUrl,
      siteUrl: session.siteUrl,
      cookies: session.cookies,
      user: session.user,
      savedAt: Date.now(),
    },
  }));
}

export async function clearSession(ctx) {
  const credentials = ctx.credentials ?? ctx.get?.('credentials');
  if (!credentials) return;
  await credentials.deleteRecord(SESSION_RECORD_KEY);
}

export async function clientFromSession(ctx, options = {}) {
  const session = await loadSession(ctx);
  if (!session) throw new SessionExpiredError('还没有登录地图书。请先调用 ditushu_login 登录。');
  const client = new DitushuClient({
    baseUrl: options.baseUrl || session.baseUrl,
    cookies: session.cookies,
  });
  return { client, session };
}

export function pageUrls(session, bookId) {
  const site = (session.siteUrl || session.baseUrl || 'https://www.ditushu.com').replace(/\/+$/, '');
  return {
    home: `${site}/book/${bookId}/`,
    edit: `${site}/book/${bookId}/draft/editor/`,
    settings: `${site}/book/${bookId}/draft/settings/table/`,
  };
}
