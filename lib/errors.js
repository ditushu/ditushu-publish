export class DitushuError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = options.name || 'DitushuError';
    this.code = options.code || 'DITUSHU_ERROR';
    this.status = options.status;
    this.detail = options.detail;
    this.data = options.data;
  }
}

export class SessionExpiredError extends DitushuError {
  constructor(message = '地图书登录状态已失效，请重新登录。', options = {}) {
    super(message, { ...options, name: 'SessionExpiredError', code: 'DITUSHU_SESSION_EXPIRED' });
  }
}

export class InputError extends DitushuError {
  constructor(message, options = {}) {
    super(message, { ...options, name: 'InputError', code: 'DITUSHU_INPUT' });
  }
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

export function describeError(error) {
  if (!error) return '未知错误';
  if (error instanceof DitushuError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return message || '未知错误';
}

/** Turn a Ditushu API error payload into a compact, human-readable message. */
export function describeApiError(data, fallback = '地图书接口返回错误') {
  if (typeof data === 'string' && data.trim()) {
    return data.trim().slice(0, 500);
  }
  if (!data || typeof data !== 'object') return fallback;
  const detail = data.detail;
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  if (Array.isArray(detail)) return detail.map((item) => String(item)).join('；').slice(0, 800);
  const fields = Array.isArray(data.error_fields) ? data.error_fields : [];
  if (fields.length > 0) {
    const names = fields.join('、');
    return `${detail || fallback}（字段：${names}）`;
  }
  const message = data.message || data.error;
  if (typeof message === 'string' && message.trim()) return message.trim();
  return fallback;
}
