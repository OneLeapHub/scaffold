// 脚手架自测：用「假 hub」（实现集成中心同一套接口形状）验证
//   三个必实接口（healthz / 游标二段 / 写入返回 id）、验票建会话 + 登录单拉 + 角色回传、
//   维护信号拒写、每日全量映射覆盖、消费封装（读金蝶 / 写 WMS）。
// 不连接真实集成中心、不动任何真实数据。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPair, exportJWK, SignJWT, jwtVerify, type JWK } from 'jose';
import { randomUUID } from 'node:crypto';
import { buildServer, type BuiltApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { approxSecondsUntil } from '../src/maintenance.js';

const SYSTEM_ID = 'demo-app';

interface FakeHub {
  app: FastifyInstance;
  url: string;
  calls: Array<{ method: string; path: string; body: any; tokenOk: boolean }>;
  profiles: Record<string, any>;
  roleReports: Array<{ accounts: Array<{ identityKey: string; roles: string[]; dept?: string | null }>; reportedAt: string }>;
  maintenance: { maintenance: boolean; maintenanceUntil: string | null };
  signTicket(opts: { sub: string; sys?: string; ttlS?: number; entry?: string }): Promise<string>;
  usedJti: Set<string>;
  token: string;
}

async function startFakeHub(): Promise<FakeHub> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const pubJwk = { ...(await exportJWK(publicKey)), kid: 'test-kid', alg: 'EdDSA', use: 'sig' } as JWK;
  const app = Fastify();
  const calls: FakeHub['calls'] = [];
  const usedJti = new Set<string>();
  const token = 'fake-app-token';
  const hub: FakeHub = {
    app,
    url: '',
    calls,
    profiles: {},
    roleReports: [],
    maintenance: { maintenance: false, maintenanceUntil: null },
    usedJti,
    token,
    async signTicket({ sub, sys = SYSTEM_ID, ttlS = 60, entry = 'app_card' }) {
      return new SignJWT({ token_use: 'ticket', sys, app_count: 2, entry })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'test-kid', typ: 'JWT' })
        .setIssuer('integration-hub')
        .setAudience('integration-hub')
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime(`${ttlS}s`)
        .setJti(randomUUID())
        .sign(privateKey);
    },
  };

  app.addHook('onRequest', async (req, reply) => {
    const p = (req.url ?? '/').split('?')[0] ?? '/';
    if (p === '/jwks' || p === '/.well-known/jwks.json') return;
    if (req.method === 'POST' && (p === '/api/v1/integrations/token' || p === '/api/v1/tickets/redeem')) return;
    const tok = req.headers['x-service-token'];
    if (tok !== token) {
      calls.push({ method: req.method, path: p, body: req.body, tokenOk: false });
      return reply.code(401).send({ bizCode: 'AUTH-1001', message: '认证失败' });
    }
  });

  app.get('/jwks', async () => ({ keys: [pubJwk] }));
  app.post('/api/v1/integrations/token', async (req) => {
    const b = (req.body ?? {}) as { client_id?: string; client_secret?: string };
    if (b.client_id !== SYSTEM_ID || b.client_secret !== 'test-secret') {
      return { bizCode: 'AUTH-1001', message: '认证失败' };
    }
    return { access_token: token, expires_in: 900 };
  });

  app.post('/api/v1/tickets/redeem', async (req, reply) => {
    const b = (req.body ?? {}) as { ticket?: string };
    calls.push({ method: 'POST', path: '/api/v1/tickets/redeem', body: b, tokenOk: true });
    try {
      const { payload } = await jwtVerify(b.ticket ?? '', publicKey, { algorithms: ['EdDSA'], issuer: 'integration-hub', audience: 'integration-hub' });
      const jti = String(payload.jti ?? '');
      if (usedJti.has(jti)) return reply.code(409).send({ bizCode: 'AUTH-1001', message: '票据已被兑换（重放）' });
      usedJti.add(jti);
      return { sub: String(payload.sub), sys: String(payload.sys), appCount: Number(payload.app_count ?? 0) };
    } catch (e) {
      const expired = /exp/i.test((e as Error).message);
      return reply.code(expired ? 410 : 400).send({ bizCode: 'AUTH-1001', message: expired ? '票据已过期' : '票据签名无效' });
    }
  });

  app.get('/api/v1/integrations/:systemId/accounts/profile-batch', async (req) => {
    const q = (req.query ?? {}) as { cursor?: string; limit?: string };
    const limit = Number(q.limit ?? 200);
    const all = Object.values(hub.profiles).sort((a, b) => String(a.identityKey).localeCompare(String(b.identityKey)));
    const start = q.cursor ? all.findIndex((p) => String(p.identityKey) > String(q.cursor)) : 0;
    const slice = all.slice(start < 0 ? all.length : start, (start < 0 ? all.length : start) + limit);
    const hasMore = (start < 0 ? all.length : start) + limit < all.length;
    return { accounts: slice, nextCursor: hasMore ? slice[slice.length - 1]!.identityKey : null };
  });

  app.get('/api/v1/integrations/:systemId/accounts/:identityKey/profile', async (req, reply) => {
    const { identityKey } = req.params as { identityKey: string };
    const p = hub.profiles[identityKey];
    if (!p || p.status !== 'active') return reply.code(404).send({ bizCode: 'INTEG-2010', message: '账号不存在或已停用' });
    return p;
  });

  app.post('/api/v1/integrations/:systemId/role-report', async (req) => {
    const b = req.body as { accounts: Array<{ identityKey: string; roles: string[]; dept?: string | null }>; reportedAt: string };
    hub.roleReports.push(b);
    return { accepted: b.accounts.length };
  });

  app.get('/api/v1/integrations/:systemId/maintenance', async () => hub.maintenance);

  app.get('/api/v1/integrations/kingdee/orders', async () => ({
    data: { items: [{ FBillNo: 'SO-1', FQty: 10 }], total: 1, cursor: '1' },
    meta: { traceId: 'trace-kd-1' },
  }));
  app.post('/api/v1/integrations/wms/logistics-order', async (req) => {
    calls.push({ method: 'POST', path: '/api/v1/integrations/wms/logistics-order', body: req.body, tokenOk: true });
    return { data: { id: 9001 }, meta: { traceId: 'trace-wms-1' } };
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address() as { port: number };
  hub.url = `http://127.0.0.1:${addr.port}`;
  return hub;
}

let hub: FakeHub;
let built: BuiltApp;
let tmpDir = '';

function cookieFrom(res: { headers: Record<string, unknown> }): string {
  const sc = res.headers['set-cookie'];
  const raw = Array.isArray(sc) ? String(sc[0]) : String(sc ?? '');
  return raw.split(';')[0] ?? '';
}

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'scaffold-test-'));
  const contractsDir = path.join(tmpDir, 'contracts');
  mkdirSync(contractsDir, { recursive: true });
  writeFileSync(
    path.join(contractsDir, 'ownership.json'),
    JSON.stringify({
      version: 'contract-r2',
      entities: [
        { name: 'DemoRecord', meaning: '演示记录', owner: { kind: 'app', code: SYSTEM_ID } },
        { name: 'Order', meaning: '销售订单', owner: { kind: 'source', code: 'kingdee' } },
      ],
    }),
  );
  writeFileSync(
    path.join(contractsDir, 'resources.json'),
    JSON.stringify([
      { code: `${SYSTEM_ID}.records`, entity: 'DemoRecord', accessMode: 'read', ownerKind: 'app', owner: SYSTEM_ID, upstream: { kind: 'app', path: `/integrations/${SYSTEM_ID}/records` } },
      { code: 'kingdee.orders', entity: 'Order', accessMode: 'read', ownerKind: 'source', owner: 'kingdee', upstream: { kind: 'http', path: '/k3cloud/orders' } },
    ]),
  );

  hub = await startFakeHub();
  hub.profiles = {
    u_dev: { identityKey: 'u_dev', displayName: '开发者甲', globalRole: 'platform_developer', standing: { developer: true, grant: false }, status: 'active', feishu: { dept: '研发部' } },
    u_grant: { identityKey: 'u_grant', displayName: '操作工乙', globalRole: 'platform_member', standing: { developer: false, grant: true }, status: 'active', feishu: { dept: '生产部' } },
    u_left: { identityKey: 'u_left', displayName: '离职丙', globalRole: 'platform_member', standing: { developer: false, grant: true }, status: 'left', feishu: { dept: '生产部' } },
  };

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    hubBase: hub.url,
    systemId: SYSTEM_ID,
    clientId: SYSTEM_ID,
    clientSecret: 'test-secret',
    sessionCookie: 'app_sid',
    maintenancePollMs: 0,
    dataFile: path.join(tmpDir, 'store.json'),
    contractsDir,
    maintenanceStateFile: path.join(tmpDir, 'maintenance.json'),
  };
  built = buildServer({ cfg, store: new Store(cfg.dataFile), timers: false });
});

afterAll(async () => {
  await built?.close();
  await hub?.app.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('三个必实接口', () => {
  it('GET /healthz → 200 {ok:true}', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('GET 游标增量：首段有 cursor，二段 cursor 推进、条数 ≤ 全量；since/cursor 兼容', async () => {
    // 写入两条
    const w1 = await built.app.inject({ method: 'POST', url: `/integrations/${SYSTEM_ID}/records`, payload: { name: 'A', probe: '__probe_x' } });
    expect(w1.statusCode).toBe(200);
    expect(w1.json().data.id).toBeTruthy();
    await built.app.inject({ method: 'POST', url: `/integrations/${SYSTEM_ID}/records`, payload: { name: 'B' } });

    const p1 = await built.app.inject({ method: 'GET', url: `/integrations/${SYSTEM_ID}/records?since=0&limit=50` });
    expect(p1.statusCode).toBe(200);
    const d1 = p1.json().data;
    expect(Array.isArray(d1.items)).toBe(true);
    expect(d1.items.length).toBe(2);
    expect(typeof d1.cursor).toBe('string');
    expect(d1.cursor.length).toBeGreaterThan(0);

    // 二段（带 cursor）：不报错、≤ 全量、cursor 非空且推进
    const p2 = await built.app.inject({ method: 'GET', url: `/integrations/${SYSTEM_ID}/records?cursor=${encodeURIComponent(d1.cursor)}&limit=50` });
    expect(p2.statusCode).toBe(200);
    const d2 = p2.json().data;
    expect(d2.items.length).toBeLessThanOrEqual(Math.max(d1.total ?? 0, d1.items.length));
    expect(typeof d2.cursor).toBe('string');
    expect(d2.cursor).not.toBe(d1.cursor);
  });

  it('POST 写入返回 data.id（容忍探针任意字段）', async () => {
    const res = await built.app.inject({
      method: 'POST',
      url: `/integrations/${SYSTEM_ID}/records`,
      payload: { probe: `__probe_${SYSTEM_ID}_123_0`, marker: '__probe_' },
    });
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j.data.id).toBeTruthy();
  });

  it('未知实体/其他系统 → 404 INTEG-2010', async () => {
    const r1 = await built.app.inject({ method: 'GET', url: `/integrations/${SYSTEM_ID}/nope` });
    expect(r1.statusCode).toBe(404);
    expect(r1.json().bizCode).toBe('INTEG-2010');
    const r2 = await built.app.inject({ method: 'GET', url: '/integrations/other-app/records' });
    expect(r2.statusCode).toBe(404);
  });
});

describe('身份链路三件', () => {
  it('验票：#ticket 兑换 200 → 建会话 → 登录单拉 profile 映射角色 → 全量 role-report', async () => {
    const ticket = await hub.signTicket({ sub: 'u_dev' });
    const res = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket } });
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j.ok).toBe(true);
    expect(j.sub).toBe('u_dev');
    expect(j.appCount).toBe(2);
    expect(j.showBackToHub).toBe(true);
    expect(j.roles).toEqual(['应用管理员']);
    expect(j.reported).toBe(1);
    // 本地轻映射以 identity_key 为主键
    expect(built.store.getUser('u_dev')?.displayName).toBe('开发者甲');
    // 角色回传是全量覆盖（一份数组）
    expect(hub.roleReports.length).toBe(1);
    expect(hub.roleReports[0]!.accounts).toEqual([{ identityKey: 'u_dev', roles: ['应用管理员'], dept: '研发部' }]);

    // 带 cookie 读 /api/me
    const cookie = cookieFrom(res);
    const me = await built.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().identityKey).toBe('u_dev');
  });

  it('验票：重放 409 / 过期 410 / 签名无效 400 一律拒绝，不建会话', async () => {
    const ticket = await hub.signTicket({ sub: 'u_dev' });
    const first = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket } });
    expect(first.statusCode).toBe(200);
    const replay = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket } });
    expect(replay.json().ok).toBe(false);
    expect(replay.json().reason).toBe('replayed');
    expect(replay.json().status).toBe(409);

    const expired = await hub.signTicket({ sub: 'u_dev', ttlS: -10 });
    const rExp = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket: expired } });
    expect(rExp.json().ok).toBe(false);
    expect(rExp.json().reason).toBe('expired');
    expect(rExp.json().status).toBe(410);
    expect(rExp.json().userMessage).toContain('登录链接已失效');

    const bad = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket: 'not.a.jwt' } });
    expect(bad.json().ok).toBe(false);
    expect(bad.json().reason).toBe('bad_sig');
    expect(bad.json().status).toBe(400);

    const none = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: {} });
    expect(none.json().reason).toBe('no_ticket');
  });

  it('每日全量映射：profile-batch 翻页 → 覆盖式重写本地角色；离职账号冻结清权；再全量回传', async () => {
    const r = await built.dailySync();
    expect(r.mapped).toBe(3);
    expect(r.accepted).toBe(2); // 只回传 active 的账号（离职不回传）
    expect(built.store.getUser('u_grant')?.roles).toEqual(['操作工']);
    expect(built.store.getUser('u_left')?.frozen).toBe(true);
    expect(built.store.getUser('u_left')?.roles).toEqual([]);
    const last = hub.roleReports[hub.roleReports.length - 1]!;
    expect(last.accounts.map((a) => a.identityKey).sort()).toEqual(['u_dev', 'u_grant']);
    // 重复跑幂等
    const r2 = await built.dailySync();
    expect(r2.mapped).toBe(3);
  });

  it('本地角色变更 → 即时全量回传（固定项⑤）', async () => {
    const ticket = await hub.signTicket({ sub: 'u_dev' });
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket } });
    const cookie = cookieFrom(login);
    const put = await built.app.inject({
      method: 'PUT',
      url: '/api/admin/users/u_grant/roles',
      headers: { cookie },
      payload: { roles: ['主管'] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().ok).toBe(true);
    expect(put.json().reported).toBe(2);
    const last = hub.roleReports[hub.roleReports.length - 1]!;
    expect(last.accounts.find((a) => a.identityKey === 'u_grant')?.roles).toEqual(['主管']);
  });
});

describe('维护窗口（大版本停机部署接入契约）', () => {
  it('维护信号 maintenance=true 时：写 API 拒写、读 API 不受影响', async () => {
    hub.maintenance = { maintenance: true, maintenanceUntil: new Date(Date.now() + 30_000).toISOString() };
    const m = await built.app.inject({ method: 'GET', url: '/api/maintenance' });
    expect(m.json().maintenance).toBe(true);
    expect(m.json().approxSeconds).toBeGreaterThan(0);

    // 写 API 拒写（POST/PUT/PATCH/DELETE）
    const w = await built.app.inject({ method: 'POST', url: '/api/logistics-orders', payload: { orderNo: 'x', sku: 'y', qty: 1 } });
    expect(w.statusCode).toBe(503);
    expect(w.json().bizCode).toBe('MAINTENANCE');

    // 读 API 不受影响（healthz、管道 GET）
    const h = await built.app.inject({ method: 'GET', url: '/healthz' });
    expect(h.statusCode).toBe(200);
    const list = await built.app.inject({ method: 'GET', url: `/integrations/${SYSTEM_ID}/records?since=0&limit=10` });
    expect(list.statusCode).toBe(200);

    // 切回
    hub.maintenance = { maintenance: false, maintenanceUntil: null };
    const m2 = await built.app.inject({ method: 'GET', url: '/api/maintenance' });
    expect(m2.json().maintenance).toBe(false);
  });

  it('本地开关（部署脚本切维护态/切回）：维护中拒写，切回恢复', async () => {
    const on = await built.app.inject({ method: 'POST', url: '/api/ops/maintenance', payload: { on: true, until: new Date(Date.now() + 20_000).toISOString(), reason: '大版本升级' } });
    expect(on.statusCode).toBe(200);
    expect(built.gate.isMaintenance()).toBe(true);
    const w = await built.app.inject({ method: 'POST', url: '/integrations/' + SYSTEM_ID + '/records', payload: { a: 1 } });
    expect(w.statusCode).toBe(503);
    await built.app.inject({ method: 'POST', url: '/api/ops/maintenance', payload: { on: false } });
    expect(built.gate.isMaintenance()).toBe(false);
  });

  it('本地开关落盘：停机部署容器重启后维护态仍生效（停旧起新期间不露半成品）', async () => {
    const until = new Date(Date.now() + 60_000).toISOString();
    await built.app.inject({ method: 'POST', url: '/api/ops/maintenance', payload: { on: true, until, reason: '停机部署' } });
    const again = buildServer({ cfg: built.cfg, store: built.store, timers: false });
    try {
      expect(again.gate.isMaintenance()).toBe(true);
      expect(again.gate.effectiveUntil()).toBe(until);
      const w = await again.app.inject({ method: 'POST', url: '/integrations/' + SYSTEM_ID + '/records', payload: { a: 1 } });
      expect(w.statusCode).toBe(503);
      expect(w.json().bizCode).toBe('MAINTENANCE');
    } finally {
      // 重启后的新进程切回（部署脚本探测 ok 后调用）→ 落盘状态清掉
      await again.app.inject({ method: 'POST', url: '/api/ops/maintenance', payload: { on: false } });
      expect(again.gate.isMaintenance()).toBe(false);
      await again.close();
    }
    // 再次重启应恢复为未维护
    const third = buildServer({ cfg: built.cfg, store: built.store, timers: false });
    try {
      expect(third.gate.isMaintenance()).toBe(false);
    } finally {
      await third.close();
    }
  });

  it('本地 until 到期后自动退出维护态（不写死时间）', async () => {
    await built.app.inject({ method: 'POST', url: '/api/ops/maintenance', payload: { on: true, until: new Date(Date.now() + 20).toISOString() } });
    expect(built.gate.isMaintenance()).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(built.gate.isMaintenance()).toBe(false);
    await built.app.inject({ method: 'POST', url: '/api/ops/maintenance', payload: { on: false } });
  });
});

describe('消费封装（走 hub 代理，不直连外部源）', () => {
  it('读金蝶订单：GET /api/orders → hub 代理 → 返回 items + traceId', async () => {
    const ticket = await hub.signTicket({ sub: 'u_dev' });
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket } });
    const cookie = cookieFrom(login);
    const r = await built.app.inject({ method: 'GET', url: '/api/orders?limit=5', headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.json().items[0].FBillNo).toBe('SO-1');
    expect(r.json().traceId).toBe('trace-kd-1');
  });

  it('写 WMS 物流单：POST /api/logistics-orders → hub 代理 → 只透传契约 params 字段', async () => {
    const ticket = await hub.signTicket({ sub: 'u_dev' });
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/ticket', payload: { ticket } });
    const cookie = cookieFrom(login);
    const r = await built.app.inject({
      method: 'POST',
      url: '/api/logistics-orders',
      headers: { cookie },
      payload: { orderNo: 'SO-1', sku: 'SKU-1', qty: 3, extra: 'drop-me' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().id).toBe(9001);
    const call = hub.calls.filter((c) => c.path === '/api/v1/integrations/wms/logistics-order').pop()!;
    expect(call.body).toEqual({ orderNo: 'SO-1', sku: 'SKU-1', qty: 3 });
  });
});

describe('工具函数', () => {
  it('approxSecondsUntil 按 maintenanceUntil 计算，不写死', () => {
    const now = Date.now();
    expect(approxSecondsUntil(new Date(now + 30_000).toISOString(), now)).toBe(30);
    expect(approxSecondsUntil(null, now)).toBe(0);
    expect(approxSecondsUntil(new Date(now - 1000).toISOString(), now)).toBe(0);
  });
});
