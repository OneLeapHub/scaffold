#!/usr/bin/env node
// 专业系统侧接入参考实现（M8 · S1 换 token 缓存 / S4 深链接 #ticket= 验票）
// -----------------------------------------------------------------------------
// 定位：供各专业系统仓库拷贝/参考的零依赖客户端（Node 18+ 自带 fetch 即可）。
//   · S1：POST /api/v1/integrations/token 换应用令牌（EdDSA JWT，900s）
//          未过期直接复用；到期前 tokenSkewMs（默认 60s）提前刷新；
//          并发请求 single-flight 合并成一次换 token；业务请求 401 时强制刷新并只重试一次。
//   · S4：解析跳转深链接 fragment 里的 #ticket=<jwt> → POST /api/v1/tickets/redeem
//          200 → 建本地会话（sub / sys / appCount），appCount > 1 时显示「返回平台」入口；
//          409 已兑换（重放）/ 410 已过期 / 400 签名无效 分别给出可展示的文案键。
//          无论成败都建议清掉地址栏 fragment（ticket 一次性，清掉避免留在历史记录）。
//   · S2（契约三态 check:hub）见 contracts/check-hub.mjs / check-hub-core.mjs；
//   · S3（部署五步 + deploy-report 回调）见 scripts/deploy.sh。
// 凭据只从 .env 读（HUB_BASE / HUB_SYSTEM_ID / HUB_CLIENT_ID / HUB_CLIENT_SECRET），
// 不在前端暴露，不写进日志。
// -----------------------------------------------------------------------------

export const DEFAULT_TTL_S = 900;
export const TOKEN_SKEW_MS = 60_000;

/**
 * 从地址栏 fragment 里解析一次性票据。
 * 支持 "#ticket=<jwt>"、完整 URL "https://x.internal/#ticket=<jwt>"、以及 "a=1&ticket=<jwt>"。
 * @param {string} hash
 * @returns {string | null}
 */
export function parseTicketFromHash(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  let frag = hash;
  const hashIdx = frag.indexOf('#');
  if (frag.startsWith('http://') || frag.startsWith('https://')) {
    frag = hashIdx >= 0 ? frag.slice(hashIdx + 1) : '';
  } else if (frag.startsWith('#')) {
    frag = frag.slice(1);
  }
  if (!frag) return null;
  for (const part of frag.split(/[&;]/)) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== 'ticket') continue;
    const raw = part.slice(idx + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw) || null;
    } catch {
      return raw;
    }
  }
  return null;
}

/**
 * 把 redeem 失败结果翻译成页面可直接展示的键（文案由应用自己写）。
 * @param {number} status
 * @returns {'replayed' | 'expired' | 'bad_sig' | 'error'}
 */
export function classifyRedeemFailure(status) {
  if (status === 409) return 'replayed';
  if (status === 410) return 'expired';
  if (status === 400) return 'bad_sig';
  return 'error';
}

/**
 * 创建 hub 客户端。所有外部依赖可注入，便于单测。
 * @param {{
 *   hubBase: string,
 *   clientId?: string,
 *   systemId?: string,
 *   clientSecret: string,
 *   fetchImpl?: (url: string, init?: any) => Promise<any>,
 *   now?: () => number,
 *   tokenSkewMs?: number,
 *   timeoutMs?: number,
 * }} options
 */
export function createHubClient(options) {
  const opts = options ?? {};
  const hubBase = opts.hubBase;
  const clientId = opts.clientId ?? opts.systemId;
  const clientSecret = opts.clientSecret;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? (() => Date.now());
  const tokenSkewMs = Number.isFinite(opts.tokenSkewMs) ? Number(opts.tokenSkewMs) : TOKEN_SKEW_MS;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Number(opts.timeoutMs) : 10_000;

  if (!hubBase) throw new Error('createHubClient: hubBase is required');
  if (!clientId) throw new Error('createHubClient: clientId (or systemId) is required');
  if (!clientSecret) throw new Error('createHubClient: clientSecret is required');
  if (typeof fetchImpl !== 'function') throw new Error('createHubClient: fetch is not available');

  const base = String(hubBase).replace(/\/+$/, '');
  /** @type {{ token: string, expiresAt: number } | null} */
  let cached = null;
  /** @type {Promise<string> | null} */
  let inflight = null;
  let tokenFetches = 0;

  function signal() {
    return timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  }

  async function fetchToken() {
    tokenFetches += 1;
    const res = await fetchImpl(`${base}/api/v1/integrations/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
      signal: signal(),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res || res.status < 200 || res.status >= 300 || !body || typeof body.access_token !== 'string') {
      const err = new Error(
        (body && typeof body.message === 'string' && body.message) || `token endpoint HTTP ${res ? res.status : 0}`,
      );
      err.status = res ? res.status : 0;
      err.bizCode = body ? body.bizCode : undefined;
      throw err;
    }
    const ttlS =
      Number.isFinite(Number(body.expires_in)) && Number(body.expires_in) > 0 ? Number(body.expires_in) : DEFAULT_TTL_S;
    cached = { token: body.access_token, expiresAt: now() + ttlS * 1000 };
    return cached.token;
  }

  /** 取可用应用令牌：未过期复用、到期前 skew 提前刷新、并发 single-flight */
  async function getToken(tokenOpts = {}) {
    const force = tokenOpts.force === true;
    if (!force && cached && now() < cached.expiresAt - tokenSkewMs) return cached.token;
    if (inflight) return inflight;
    const p = fetchToken();
    inflight = p;
    try {
      return await p;
    } finally {
      if (inflight === p) inflight = null;
    }
  }

  async function rawFetch(url, init) {
    return fetchImpl(url, init);
  }

  /**
   * 调 hub API（带应用令牌；401 时强制刷新令牌并重试一次）。
   * @param {string} method
   * @param {string} path
   * @param {{ body?: unknown, headers?: Record<string, string>, auth?: boolean, retryOn401?: boolean }} [callOpts]
   */
  async function api(method, path, callOpts = {}) {
    const auth = callOpts.auth !== false;
    const retryOn401 = callOpts.retryOn401 !== false;
    const url = /^https?:\/\//.test(path) ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;

    async function once(token) {
      const headers = { ...(callOpts.headers ?? {}) };
      if (callOpts.body !== undefined) headers['content-type'] = headers['content-type'] ?? 'application/json';
      // 应用令牌必须走 x-service-token（Authorization: Bearer 在集成中心是运维令牌通道，应用 JWT 会被拒）
      if (auth && token) headers['x-service-token'] = token;
      return rawFetch(url, {
        method,
        headers,
        body: callOpts.body === undefined ? undefined : JSON.stringify(callOpts.body),
        signal: signal(),
      });
    }

    let res = await once(auth ? await getToken() : undefined);
    if (auth && retryOn401 && res && res.status === 401) {
      const fresh = await getToken({ force: true });
      res = await once(fresh);
    }
    return res;
  }

  async function readJson(res) {
    if (!res) return null;
    try {
      return await res.json();
    } catch {
      return null;
    }
  }

  /**
   * S4：兑换一次性用户票据。
   * 成功 → { ok: true, sub, sys, appCount, showBackToHub }；失败 → { ok: false, status, reason, bizCode, message }
   */
  async function redeemTicket(ticket) {
    const res = await api('POST', '/api/v1/tickets/redeem', { body: { ticket }, auth: false });
    const body = await readJson(res);
    const status = res ? res.status : 0;
    if (status === 200 && body && typeof body.sub === 'string') {
      const appCount = Number(body.appCount) > 0 ? Number(body.appCount) : 0;
      return {
        ok: true,
        status,
        sub: body.sub,
        sys: typeof body.sys === 'string' ? body.sys : '',
        appCount,
        // appCount > 1：顶栏显示「返回平台」；只有 1 个应用时返回平台无意义（回到列表还是它）
        showBackToHub: appCount > 1,
      };
    }
    return {
      ok: false,
      status,
      reason: classifyRedeemFailure(status),
      bizCode: body ? body.bizCode ?? null : null,
      message: body && typeof body.message === 'string' ? body.message : '',
    };
  }

  /**
   * S4：深链接入口一站式处理 —— 解析 fragment → 兑换 → 给出建本地会话所需事实。
   * 调用方拿到 ok=true 后用 sub 建本地会话；clearHash=true 时应 replaceState 清掉 fragment。
   */
  async function handleDeepLink(hash) {
    const ticket = parseTicketFromHash(hash);
    if (!ticket) return { ok: false, status: 0, reason: 'no_ticket', clearHash: false };
    const r = await redeemTicket(ticket);
    return { ...r, clearHash: true };
  }

  return {
    getToken,
    api,
    redeemTicket,
    handleDeepLink,
    stats: () => ({ tokenFetches }),
  };
}

/**
 * 从 .env 五行创建客户端（部署机 / 服务端用；前端不要调用）。
 * @param {Record<string, string | undefined>} [env]
 */
export function createHubClientFromEnv(env = process.env) {
  return createHubClient({
    hubBase: env.HUB_BASE ?? '',
    systemId: env.HUB_SYSTEM_ID,
    clientId: env.HUB_CLIENT_ID ?? env.HUB_SYSTEM_ID,
    clientSecret: env.HUB_CLIENT_SECRET ?? '',
  });
}
