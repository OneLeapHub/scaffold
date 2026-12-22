// 集成中心服务端客户端封装：统一换 token 缓存（x-service-token）、错误码归一、机器接口封装。
// 所有 hub 调用只发生在服务端；HUB_CLIENT_SECRET 绝不下发到前端。
import { createHubClient, type HubClient } from './hub-client.mjs';
import type { ScaffoldConfig } from './config.js';

export interface HubResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  bizCode: string | null;
  message: string;
  traceId: string | null;
  raw: unknown;
}

export interface ProfileView {
  identityKey: string;
  displayName: string;
  /** platform_admin_super | platform_admin_onlyview | platform_developer | platform_member */
  globalRole: string;
  standing: { developer: boolean; grant: boolean };
  status: 'active' | 'disabled' | 'left';
  feishu?: { dept?: string; title?: string };
}

export interface HubClientWrapper {
  raw: HubClient;
  getProfile(identityKey: string): Promise<HubResult<ProfileView>>;
  getProfileBatch(cursor: string, limit?: number): Promise<HubResult<{ accounts: ProfileView[]; nextCursor: string | null }>>;
  reportRoles(accounts: Array<{ identityKey: string; roles: string[]; dept?: string | null }>): Promise<HubResult<{ accepted: number }>>;
  getMaintenance(): Promise<HubResult<{ maintenance: boolean; maintenanceUntil: string | null }>>;
  redeemTicket(ticket: string): ReturnType<HubClient['redeemTicket']>;
  /** 消费外部源（读）：GET /api/v1/integrations/{src}/{entity}?lastModifiedAtFrom=&createdAtFrom=&limit=&cursor= */
  proxyRead(src: string, entity: string, query?: Record<string, string | number | undefined>): Promise<HubResult<unknown>>;
  /** 消费外部源（写）：POST /api/v1/integrations/{src}/{entity}，body 只能含契约 upstream.params 列出的参数名 */
  proxyWrite(src: string, entity: string, body: Record<string, unknown>): Promise<HubResult<unknown>>;
}

function qs(query: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && String(v) !== '') p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export function createHub(cfg: ScaffoldConfig): HubClientWrapper {
  const raw = createHubClient({
    hubBase: cfg.hubBase,
    clientId: cfg.clientId,
    systemId: cfg.systemId,
    clientSecret: cfg.clientSecret,
  });

  async function call<T>(method: 'GET' | 'POST', path: string, opts?: { body?: unknown; auth?: boolean }): Promise<HubResult<T>> {
    try {
      const res = await raw.api(method, path, { body: opts?.body, auth: opts?.auth !== false });
      let json: any = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      const status = res.status;
      return {
        ok: status >= 200 && status < 300,
        status,
        data: (json && typeof json === 'object' && 'data' in json && json.data !== undefined ? json.data : json) as T | null,
        bizCode: json && typeof json.bizCode === 'string' ? json.bizCode : null,
        message: json && typeof json.message === 'string' ? json.message : status >= 400 ? `HTTP ${status}` : '',
        traceId: json?.meta?.traceId ?? null,
        raw: json,
      };
    } catch (e) {
      // 网络异常/超时：按 502 语义返回（不自造 AUTH/INTEG 码；由调用方决定怎么兜）
      return { ok: false, status: 0, data: null, bizCode: null, message: (e as Error).message, traceId: null, raw: null };
    }
  }

  return {
    raw,
    async getProfile(identityKey) {
      return call<ProfileView>('GET', `/api/v1/integrations/${cfg.systemId}/accounts/${encodeURIComponent(identityKey)}/profile`);
    },
    async getProfileBatch(cursor, limit = 200) {
      const res = await call<{ accounts: ProfileView[]; nextCursor: string | null }>(
        'GET',
        `/api/v1/integrations/${cfg.systemId}/accounts/profile-batch${qs({ cursor, limit })}`,
      );
      if (res.ok && res.raw && typeof res.raw === 'object') {
        const b = res.raw as { accounts?: ProfileView[]; nextCursor?: string | null };
        res.data = { accounts: Array.isArray(b.accounts) ? b.accounts : [], nextCursor: b.nextCursor ?? null };
      }
      return res;
    },
    async reportRoles(accounts) {
      return call<{ accepted: number }>('POST', `/api/v1/integrations/${cfg.systemId}/role-report`, {
        body: { accounts, reportedAt: new Date().toISOString() },
      });
    },
    async getMaintenance() {
      return call<{ maintenance: boolean; maintenanceUntil: string | null }>(
        'GET',
        `/api/v1/integrations/${cfg.systemId}/maintenance`,
      );
    },
    redeemTicket(ticket) {
      return raw.redeemTicket(ticket);
    },
    async proxyRead(src, entity, query) {
      return call('GET', `/api/v1/integrations/${src}/${entity}${qs({ limit: 50, ...(query ?? {}) })}`);
    },
    async proxyWrite(src, entity, body) {
      return call('POST', `/api/v1/integrations/${src}/${entity}`, { body });
    },
  };
}
