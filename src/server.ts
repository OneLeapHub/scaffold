// 业务系统接入集成中心 · 最小可运行脚手架
// 包含：
//   · 三个必实接口：GET /healthz、GET/POST /integrations/{systemId}/{seg}（游标增量 / 写入返回 id）
//   · 身份链路三件：POST /api/auth/ticket（验票建会话）、登录单拉 profile、role-report 全量回传
//   · 维护信号：轮询 hub maintenance + 本地开关 + 写 API 维护窗口拒写 + 前端全局拦截
//   · 消费封装示例：GET /api/orders（读金蝶）、POST /api/logistics-orders（回写 WMS）
// 说明：own 实体从只读契约包 contracts/ 读取（装包即锚）；正式业务系统把 store.ts 换成自己的业务库。
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { assertHubConfig, loadConfig, projectRoot, type ScaffoldConfig } from './config.js';
import { loadOwnEntities, type OwnEntity } from './entities.js';
import { createHub, type HubClientWrapper, type ProfileView } from './hub.js';
import {
  mapProfileToRoles,
  TICKET_MESSAGES,
  ticketBelongsToSystem,
  type Session,
  type TicketOutcome,
} from './identity.js';
import { approxSecondsUntil, createMaintenanceGate, type MaintenanceGate } from './maintenance.js';
import { Store, type LocalUser } from './store.js';

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 50;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/** 游标编码：`v1:<seq>:<stamp>`；stamp 只保证每次返回的 cursor 不重复（探针对二段要求 cursor 推进） */
let lastStamp = 0;
function encodeCursor(seq: number): string {
  const stamp = Math.max(Date.now(), lastStamp + 1);
  lastStamp = stamp;
  return `v1:${seq}:${stamp}`;
}
function decodeCursorSeq(cursor: string): number {
  const m = /^v1:(\d+):/.exec(cursor);
  if (m) return Number(m[1]);
  const n = Number(cursor);
  return Number.isFinite(n) ? n : 0;
}

export interface BuildOptions {
  cfg?: ScaffoldConfig;
  store?: Store;
  hub?: HubClientWrapper;
  /** 测试可关后台定时器（每日 02:00 映射 / 维护信号轮询） */
  timers?: boolean;
}

export interface BuiltApp {
  app: FastifyInstance;
  cfg: ScaffoldConfig;
  store: Store;
  hub: HubClientWrapper;
  gate: MaintenanceGate;
  entities: OwnEntity[];
  /** 手动触发一次每日全量映射（测试/运维用） */
  dailySync(): Promise<{ mapped: number; accepted: number }>;
  close(): Promise<void>;
}

export function buildServer(opts: BuildOptions = {}): BuiltApp {
  const cfg = opts.cfg ?? loadConfig();
  const store = opts.store ?? new Store(cfg.dataFile);
  const hub = opts.hub ?? createHub(cfg);
  const gate = createMaintenanceGate(hub, { stateFile: cfg.maintenanceStateFile ?? null });
  const entities = loadOwnEntities(cfg.contractsDir, cfg.systemId);
  const app = Fastify({ logger: process.env.LOG_LEVEL !== 'silent' ? { level: process.env.LOG_LEVEL ?? 'info' } : false });
  const timers = opts.timers !== false;

  // 会话存内存 Map（重启失效；正式实现可换持久化会话表，但身份主键必须是 identity_key）
  const sessions = new Map<string, Session>();

  const entityBySeg = new Map(entities.map((e) => [e.seg, e]));
  const entityByName = new Map(entities.map((e) => [e.entity, e]));

  // ── 静态页（最小演示壳：验票入口 + 维护拦截 + 用户信息） ──
  app.get('/', async (_req, reply) => {
    const file = path.join(projectRoot, 'public', 'index.html');
    const html = existsSync(file) ? readFileSync(file, 'utf8') : '<!doctype html><meta charset="utf-8"><h1>业务系统脚手架</h1>';
    return reply.type('text/html; charset=utf-8').send(html);
  });
  app.get('/ticket-expired', async (_req, reply) => {
    return reply
      .type('text/html; charset=utf-8')
      .send(
        '<!doctype html><meta charset="utf-8"><title>登录链接已失效</title><body style="font-family:system-ui;padding:48px"><h2>登录链接已失效</h2><p>请从集成中心重新进入。</p></body>',
      );
  });

  // ── 必实接口 ①：GET /healthz（200 {"ok":true}，不查库不查外部；探活 3s 超时） ──
  app.get('/healthz', async () => ({ ok: true }));

  // ── 必实接口 ②：GET /integrations/{systemId}/{seg}?since=&cursor=&limit= ──
  // 游标增量，不返回全量；每页都必须返回推进后的 cursor（即使没有更多数据也要换一个值）。
  // 鉴权边界：这两个管道接口由 hub 代理/探针直连调用，鉴权在 hub 侧完成；本应用不要求 token。
  app.get('/integrations/:systemId/:seg', async (req, reply) => {
    const { systemId, seg } = req.params as { systemId: string; seg: string };
    if (systemId !== cfg.systemId) return reply.code(404).send({ bizCode: 'INTEG-2010', message: '系统未注册' });
    const ent = entityBySeg.get(seg);
    if (!ent) return reply.code(404).send({ bizCode: 'INTEG-2010', message: `资源不存在：${systemId}.${seg}` });

    const q = (req.query ?? {}) as { since?: string; cursor?: string; limit?: string; lastModifiedAtFrom?: string; createdAtFrom?: string };
    const limitRaw = Number(q.limit ?? DEFAULT_LIMIT);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : DEFAULT_LIMIT));

    const all = store.list(ent.entity).sort((a, b) => a.seq - b.seq);
    let afterSeq = 0;
    if (q.cursor) {
      afterSeq = decodeCursorSeq(q.cursor);
    } else if (q.since) {
      if (/^\d+$/.test(q.since)) afterSeq = Number(q.since);
      else {
        const t = new Date(q.since).getTime();
        if (Number.isFinite(t)) afterSeq = all.filter((r) => new Date(r.updatedAt).getTime() <= t).reduce((m, r) => Math.max(m, r.seq), 0);
      }
    }
    let rows = all.filter((r) => r.seq > afterSeq);
    if (q.lastModifiedAtFrom) {
      const t = new Date(q.lastModifiedAtFrom).getTime();
      if (Number.isFinite(t)) rows = rows.filter((r) => new Date(r.updatedAt).getTime() >= t);
    }
    if (q.createdAtFrom) {
      const t = new Date(q.createdAtFrom).getTime();
      if (Number.isFinite(t)) rows = rows.filter((r) => new Date(r.createdAt).getTime() >= t);
    }
    const page = rows.slice(0, limit);
    const maxSeq = all.length > 0 ? all[all.length - 1]!.seq : 0;
    const nextSeq = page.length > 0 ? page[page.length - 1]!.seq : Math.max(afterSeq, maxSeq);
    const items = page.map((r) => ({ id: r.id, entity: r.entity, ...r.payload, createdAt: r.createdAt, updatedAt: r.updatedAt }));
    return { data: { items, total: all.length, cursor: encodeCursor(nextSeq) } };
  });

  // ── 必实接口 ③：POST /integrations/{systemId}/{seg}（写入返回 id；探针会投任意字段，必须容忍） ──
  app.post('/integrations/:systemId/:seg', async (req, reply) => {
    const { systemId, seg } = req.params as { systemId: string; seg: string };
    if (systemId !== cfg.systemId) return reply.code(404).send({ bizCode: 'INTEG-2010', message: '系统未注册' });
    const ent = entityBySeg.get(seg);
    if (!ent) return reply.code(404).send({ bizCode: 'INTEG-2010', message: `资源不存在：${systemId}.${seg}` });
    // 维护窗口内拒写（大版本停机部署接入契约）：仍返回可预期响应？探针只在部署成功轮后跑，维护窗口内不会探；
    // 此处按写拒处理，避免停机窗口有写入落地。
    if (gate.isMaintenance()) {
      return reply.code(503).send({ ok: false, bizCode: 'MAINTENANCE', message: '系统升级维护中，暂不接受写入', maintenanceUntil: gate.effectiveUntil() });
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rec = store.insert(ent.entity, body);
    return { data: { id: rec.id } };
  });

  // ── 演示页用：本应用 systemId 与实体段（不写死在前端）──
  app.get('/api/meta', async () => ({
    systemId: cfg.systemId,
    entities: entities.map((e) => ({ entity: e.entity, seg: e.seg, resourceCode: e.resourceCode, meaning: e.meaning })),
    segments: entities.map((e) => e.seg),
  }));

  // ── 维护信号 ──
  // 前端全局拦截轮询这个（读的是集成中心信号 + 本地开关，不写死开关/时间）
  app.get('/api/maintenance', async () => {
    await gate.refresh();
    const until = gate.effectiveUntil();
    return {
      maintenance: gate.isMaintenance(),
      maintenanceUntil: until,
      approxSeconds: approxSecondsUntil(until),
      message: '本次升级业务系统短暂不可用',
    };
  });

  // 部署脚本第一步「切维护态」/ 最后一步「切回」调用的本地开关（大版本停机部署契约第 3 条）
  app.post('/api/ops/maintenance', async (req, reply) => {
    const token = process.env.APP_OPS_TOKEN ?? '';
    if (token) {
      if (req.headers['x-app-ops-token'] !== token) return reply.code(403).send({ ok: false, message: '无权限' });
    } else {
      const ip = req.ip ?? '';
      if (!(ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) {
        return reply.code(403).send({ ok: false, message: '仅允许本机调用（或配置 APP_OPS_TOKEN）' });
      }
    }
    const body = (req.body ?? {}) as { on?: boolean; until?: string; reason?: string };
    const on = body.on === true;
    gate.setLocal(on, { until: body.until ?? null, reason: body.reason ?? null });
    return { ok: true, maintenance: gate.isMaintenance(), maintenanceUntil: gate.effectiveUntil(), reason: body.reason ?? null };
  });

  // ── 维护窗口写 API 拒写（读 API 不受影响）──
  const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const MAINTENANCE_EXEMPT = new Set(['/api/ops/maintenance', '/api/auth/ticket', '/api/auth/logout']);
  app.addHook('onRequest', async (req, reply) => {
    if (!WRITE_METHODS.has(req.method.toUpperCase())) return;
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (MAINTENANCE_EXEMPT.has(pathname)) return;
    // 管道接口已单独拒写（见上）；其余业务写 API 统一拒
    if (pathname.startsWith('/integrations/')) return;
    if (gate.isMaintenance()) {
      return reply.code(503).send({
        ok: false,
        bizCode: 'MAINTENANCE',
        message: '系统升级维护中，请稍后再试',
        maintenanceUntil: gate.effectiveUntil(),
      });
    }
  });

  // ── 身份：会话读取 ──
  function sessionOf(req: FastifyRequest): Session | null {
    const sid = parseCookies(req.headers.cookie)[cfg.sessionCookie];
    if (!sid) return null;
    const s = sessions.get(sid);
    if (!s) return null;
    const u = store.getUser(s.identityKey);
    // 停用/离职：本地会话冻结（固定项停用回归）
    if (!u || u.frozen || u.status !== 'active') return null;
    return s;
  }
  function requireSession(req: FastifyRequest, reply: FastifyReply): Session | null {
    const s = sessionOf(req);
    if (!s) {
      reply.code(401).send({ ok: false, bizCode: 'AUTH-1001', message: '未登录，请从集成中心重新进入' });
      return null;
    }
    return s;
  }

  // 把 hub 画像映射成本地用户（覆盖式；角色映射规则见 mapProfileToRoles，可按业务改）
  function toLocalUser(p: ProfileView): LocalUser {
    return {
      identityKey: p.identityKey,
      displayName: p.displayName,
      globalRole: p.globalRole,
      standing: p.standing,
      status: p.status,
      feishu: p.feishu,
      roles: p.status === 'active' ? mapProfileToRoles(p) : [],
      frozen: p.status !== 'active',
      updatedAt: new Date().toISOString(),
    };
  }

  // 全量角色回传：把本地所有用户的角色（全量覆盖，不做增量）回传 hub
  async function reportAllRoles(): Promise<{ accepted: number }> {
    const users = store.allUsers().filter((u) => u.status === 'active' && !u.frozen);
    const accounts = users.map((u) => ({
      identityKey: u.identityKey,
      roles: u.roles,
      dept: u.feishu?.dept ?? null,
    }));
    const r = await hub.reportRoles(accounts);
    if (!r.ok) {
      app.log.warn({ status: r.status, bizCode: r.bizCode, message: r.message }, 'role-report 回传失败');
      return { accepted: 0 };
    }
    return { accepted: Number(r.data?.accepted ?? accounts.length) };
  }

  // 每日 02:00 全量映射：profile-batch 翻页拉全量 → 覆盖式映射本地角色表 → 全量回传
  async function dailySync(): Promise<{ mapped: number; accepted: number }> {
    let cursor = '';
    const seen: ProfileView[] = [];
    for (let guard = 0; guard < 1000; guard++) {
      const r = await hub.getProfileBatch(cursor, 200);
      if (!r.ok || !r.data) {
        app.log.warn({ status: r.status, bizCode: r.bizCode }, 'profile-batch 拉取失败');
        break;
      }
      seen.push(...r.data.accounts);
      if (!r.data.nextCursor) break;
      cursor = r.data.nextCursor;
    }
    const locals = seen.map(toLocalUser);
    // 覆盖式重写：角色/状态完全以本次全量映射为准（旧角色无残留），清单外的账号冻结清权
    store.replaceUsers(locals);
    const { accepted } = await reportAllRoles();
    return { mapped: locals.length, accepted };
  }

  // ── 身份链路 ①：验票建本地会话 ──
  // 前端从 location.hash 取 #ticket=<jwt> 后 POST 过来（fragment 不进 Referer/访问日志）。
  // 步骤：JWKS 离线验签（60 秒内有效）→ POST /tickets/redeem → 200 {sub,sys,appCount} 才建会话。
  let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  function getJwks() {
    if (!jwks) jwks = createRemoteJWKSet(new URL(`${cfg.hubBase}/jwks`));
    return jwks;
  }

  async function verifyTicketOffline(ticket: string): Promise<{ ok: true } | { ok: false; outcome: TicketOutcome }> {
    try {
      const { payload } = await jwtVerify(ticket, getJwks(), {
        algorithms: ['EdDSA'],
        issuer: 'integration-hub',
        audience: 'integration-hub',
      });
      if (payload.token_use !== 'ticket') {
        return { ok: false, outcome: { ok: false, status: 400, reason: 'bad_sig', userMessage: TICKET_MESSAGES.bad_sig } };
      }
      if (!ticketBelongsToSystem(payload.sys as string | undefined, cfg.systemId)) {
        return { ok: false, outcome: { ok: false, status: 400, reason: 'bad_sig', userMessage: TICKET_MESSAGES.bad_sig } };
      }
      return { ok: true };
    } catch (e) {
      const msg = (e as Error).message ?? '';
      const expired = /exp/i.test(msg);
      const reason = expired ? 'expired' : 'bad_sig';
      return { ok: false, outcome: { ok: false, status: expired ? 410 : 400, reason, userMessage: TICKET_MESSAGES[reason] } };
    }
  }

  app.post('/api/auth/ticket', async (req, reply) => {
    const body = (req.body ?? {}) as { ticket?: string };
    const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
    if (!ticket) return { ok: false, status: 0, reason: 'no_ticket', userMessage: TICKET_MESSAGES.no_ticket } satisfies TicketOutcome;

    // 1) 离线验签（公钥来自 hub /jwks，缓存；不联网校验也能拒绝错签/过期）
    const local = await verifyTicketOffline(ticket);
    if (!local.ok) return local.outcome;

    // 2) 兑换（一次性消费；重放 409 / 过期 410 / 签名无效 400 一律拒绝）
    const redeemed = await hub.redeemTicket(ticket);
    if (!redeemed.ok) {
      const reason = redeemed.reason;
      return {
        ok: false,
        status: redeemed.status,
        reason,
        bizCode: redeemed.bizCode,
        message: redeemed.message,
        userMessage: TICKET_MESSAGES[reason],
      } satisfies TicketOutcome;
    }
    if (!ticketBelongsToSystem(redeemed.sys, cfg.systemId)) {
      return { ok: false, status: 400, reason: 'bad_sig', userMessage: TICKET_MESSAGES.bad_sig } satisfies TicketOutcome;
    }

    // 3) 登录单拉 profile → 覆盖式映射本地角色（403/404 = 授权缺失，不建会话）
    const prof = await hub.getProfile(redeemed.sub);
    if (!prof.ok || !prof.data) {
      const reason: TicketFailReasonLike = prof.status === 404 ? 'expired' : 'bad_sig';
      return {
        ok: false,
        status: prof.status,
        reason,
        bizCode: prof.bizCode,
        message: prof.message,
        userMessage: TICKET_MESSAGES[reason],
      } satisfies TicketOutcome;
    }
    const localUser = toLocalUser(prof.data);
    store.upsertUser(localUser);

    const sid = randomUUID();
    const session: Session = {
      id: sid,
      identityKey: localUser.identityKey,
      createdAt: Date.now(),
      showBackToHub: redeemed.showBackToHub,
      roles: localUser.roles,
      displayName: localUser.displayName,
    };
    sessions.set(sid, session);
    // 4) 登录单拉映射后 → 全量回传角色
    const rep = await reportAllRoles();

    reply.header('set-cookie', `${cfg.sessionCookie}=${sid}; Path=/; HttpOnly; SameSite=Lax`);
    return {
      ok: true,
      status: 200,
      sub: redeemed.sub,
      sys: redeemed.sys,
      appCount: redeemed.appCount,
      showBackToHub: redeemed.showBackToHub,
      identityKey: localUser.identityKey,
      displayName: localUser.displayName,
      globalRole: localUser.globalRole,
      standing: localUser.standing,
      roles: localUser.roles,
      reported: rep.accepted,
    };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const sid = parseCookies(req.headers.cookie)[cfg.sessionCookie];
    if (sid) sessions.delete(sid);
    reply.header('set-cookie', `${cfg.sessionCookie}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    return { ok: true };
  });

  app.get('/api/me', async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    const u = store.getUser(s.identityKey);
    return { ok: true, identityKey: s.identityKey, displayName: s.displayName, roles: s.roles, showBackToHub: s.showBackToHub, user: u };
  });

  // 手动触发每日全量映射（联调/运维；正式实现由每日 02:00 定时器触发）
  app.post('/api/admin/sync-roles', async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    if (!s.roles.includes('应用管理员')) return reply.code(403).send({ ok: false, message: '需要应用管理员角色' });
    const r = await dailySync();
    return { ok: true, ...r };
  });

  // 本地角色变更 → 即时全量回传（固定项⑤）
  app.put('/api/admin/users/:identityKey/roles', async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    if (!s.roles.includes('应用管理员')) return reply.code(403).send({ ok: false, message: '需要应用管理员角色' });
    const { identityKey } = req.params as { identityKey: string };
    const body = (req.body ?? {}) as { roles?: unknown };
    const roles = Array.isArray(body.roles) ? body.roles.filter((x): x is string => typeof x === 'string') : [];
    const u = store.getUser(identityKey);
    if (!u) return reply.code(404).send({ ok: false, message: '本地无该账号（需先登录过一次或跑过每日全量映射）' });
    store.upsertUser({ ...u, roles, updatedAt: new Date().toISOString() });
    const rep = await reportAllRoles();
    return { ok: true, identityKey, roles, reported: rep.accepted };
  });

  // ── 消费外部源封装示例（一律走 hub 代理，不直连金蝶/WMS） ──
  // 读：GET /api/v1/integrations/kingdee/orders?lastModifiedAtFrom=&createdAtFrom=&limit=&cursor=
  app.get('/api/orders', async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    const q = (req.query ?? {}) as { cursor?: string; limit?: string; lastModifiedAtFrom?: string; createdAtFrom?: string };
    const r = await hub.proxyRead('kingdee', 'orders', {
      cursor: q.cursor,
      limit: q.limit ?? 50,
      lastModifiedAtFrom: q.lastModifiedAtFrom,
      createdAtFrom: q.createdAtFrom,
    });
    if (!r.ok) return reply.code(r.status || 502).send({ ok: false, bizCode: r.bizCode, message: r.message, traceId: r.traceId });
    const d = r.data as { items?: unknown[]; total?: number; cursor?: string | null } | null;
    return { ok: true, items: d?.items ?? [], total: d?.total ?? 0, cursor: d?.cursor ?? null, traceId: r.traceId };
  });

  // 写：POST /api/v1/integrations/wms/logistics-order，body 只能含契约 upstream.params 列出的参数名
  app.post('/api/logistics-orders', async (req, reply) => {
    const s = requireSession(req, reply);
    if (!s) return;
    const b = (req.body ?? {}) as { orderNo?: unknown; sku?: unknown; qty?: unknown };
    const body: Record<string, unknown> = {};
    if (typeof b.orderNo === 'string') body.orderNo = b.orderNo;
    if (typeof b.sku === 'string') body.sku = b.sku;
    if (typeof b.qty === 'number') body.qty = b.qty;
    const r = await hub.proxyWrite('wms', 'logistics-order', body);
    if (!r.ok) return reply.code(r.status || 502).send({ ok: false, bizCode: r.bizCode, message: r.message, traceId: r.traceId });
    const d = r.data as { id?: unknown } | null;
    return { ok: true, id: d?.id ?? null, traceId: r.traceId };
  });

  // ── 后台定时器：维护信号轮询 + 每日 02:00 全量映射 + 清理过期会话 ──
  let pollTimer: NodeJS.Timeout | null = null;
  let dailyTimer: NodeJS.Timeout | null = null;
  if (timers) {
    if (cfg.maintenancePollMs > 0) {
      void gate.refresh();
      pollTimer = setInterval(() => void gate.refresh(), cfg.maintenancePollMs);
      pollTimer.unref?.();
    }
    const scheduleDaily = () => {
      const now = new Date();
      const next = new Date(now);
      next.setHours(2, 0, 0, 0);
      if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
      dailyTimer = setTimeout(() => {
        void dailySync().catch((e) => app.log.warn({ err: e }, '每日映射失败'));
        scheduleDaily();
      }, next.getTime() - now.getTime());
      dailyTimer.unref?.();
    };
    scheduleDaily();
  }

  return {
    app,
    cfg,
    store,
    hub,
    gate,
    entities,
    dailySync,
    async close() {
      if (pollTimer) clearInterval(pollTimer);
      if (dailyTimer) clearTimeout(dailyTimer);
      await app.close();
    },
  };
}

type TicketFailReasonLike = 'replayed' | 'expired' | 'bad_sig' | 'error';

async function main() {
  const cfg = loadConfig();
  assertHubConfig(cfg);
  const built = buildServer({ cfg });
  await built.app.listen({ host: cfg.host, port: cfg.port });
  built.app.log.info(`业务系统脚手架已启动：systemId=${cfg.systemId} 监听 ${cfg.host}:${cfg.port}`);
}

// 直接执行入口判断：开发期 `tsx src/server.ts` 跑 src/，构建后 `node dist/server.js` 跑 dist/（容器 CMD 走这条）
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun =
  entryPath === path.resolve(projectRoot, 'src', 'server.ts') ||
  entryPath === path.resolve(projectRoot, 'dist', 'server.js');
if (isDirectRun) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
