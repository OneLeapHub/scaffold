# 业务系统对接集成中心 · API 明细

> 基址：`{HUB_BASE}`（本机 `http://127.0.0.1:3100`；云端 `http://8.136.125.31:3100`）。
> 配套：`./adapter-spec.md`（必须遵守的规范）、本仓即可运行实现 **https://github.com/OneLeapHub/scaffold**、契约包 **https://github.com/OneLeapHub/contracts**（tag 与平台 `GET /meta` 返回的 `contractVersion` 一致）。
> 本文件在集成中心仓库 `docs/` 与脚手架仓 `docs/` 各有一份同版。
> 鉴权通道三种，别混：
> - **应用令牌**：头 `x-service-token: <EdDSA JWT>`，`sub = systemId`。**业务系统机器调用一律用这个**。
> - **Web 会话**：`Cookie: hub_sid=...`（平台页面登录后）；只用于平台 Web / 开发者操作。
> - **运维令牌**：`Authorization: Bearer <OPS_TOKEN>` 或 `x-ops-token`；只给 `lock/unlock`、受控部署通道、命令行工具用，**应用不要用**。
>
> 公开端点（无鉴权）：`GET /healthz`、`GET /meta`、`GET /jwks`、`GET /.well-known/jwks.json`、`POST /api/v1/integrations/token`、`POST /api/v1/tickets/redeem`、`POST /hooks/:systemId`（验 `whs_` 签名）。
> 错误响应统一：`{ bizCode, message, details?, meta:{ traceId } }`（见 `adapter-spec.md` §10.1）。
> 除特别说明外，成功响应均带 `meta.traceId`。

---

## 一、业务系统机器调用（应用 → hub，用 `x-service-token` 或公开）

### 1. 换应用令牌（公开）
`POST /api/v1/integrations/token` · 无鉴权
```json
// 请求
{ "client_id": "<systemId>", "client_secret": "<HUB_CLIENT_SECRET，hsk_ 开头>" }
// 200
{ "access_token": "<EdDSA JWT>", "expires_in": 900 }
```
- JWT claims：`alg EdDSA`、`kid`、`iss=aud=integration-hub`、`sub=<systemId>`、`token_use='app'`、`jti`。
- 失败统一 401 `AUTH-1001`；限流 429 `RATE-5001`（每 `client_id` 60 秒 30 次，成功清零）。
- 缓存 900s、到期前 60s 提前换、并发 single-flight、业务 401 强制刷新只重试一次（见 `src/hub-client.mjs`）。

### 2. 取公钥（公开，离线验票用）
`GET /jwks` 或 `GET /.well-known/jwks.json` · 无鉴权 → JWKS（`jose.createRemoteJWKSet` 直接用）。
票据验签参数：`algorithms:['EdDSA']`、`issuer:'integration-hub'`、`audience:'integration-hub'`、`token_use==='ticket'`、`sys===本系统 systemId`。

### 3. 兑换用户票据（公开）
`POST /api/v1/tickets/redeem` · 无鉴权
```json
// 请求
{ "ticket": "<jwt from #ticket=>" }
// 200
{ "sub": "<identity_key>", "sys": "<systemId>", "appCount": 2 }
```
- 错误（应用按状态码给文案）：`409` 已兑换/重放 · `410` 已过期 · `400` 签名无效/缺 claim（body 仍为 `AUTH-1001`）。
- `appCount > 1` 才显示「返回平台」；`sub` 即 `identity_key`（企业=飞书 user_id，个人=union_id）。
- 平台侧签票入口：`POST /api/v1/tickets/issue`（Web 会话，body `{systemId}` → `{systemId, ticket, url, entry:'app_card', appCount, expiresIn, env, meta}`；`url = {appBase}/#ticket=<encodeURIComponent(jwt)>`；frozen 409 `INTEG-2012`；未开放 403 `AUTH-1002`；系统不存在 404 `INTEG-2007`；无 `identity_key` 或账号停用 403 `AUTH-1002`）。

### 4. 单拉账号画像
`GET /api/v1/integrations/{systemId}/accounts/{identityKey}/profile` · `x-service-token`（`sub===systemId`）
```json
// 200
{ "identityKey":"ou_xxx", "displayName":"张三",
  "globalRole":"platform_admin_super|platform_admin_onlyview|platform_developer|platform_member",
  "standing":{ "developer": true, "grant": false },
  "status":"active|disabled|left",
  "feishu":{ "dept":"生产部", "title":"主管" },
  "meta":{ "traceId":"..." } }
```
- `404 INTEG-2010`：账号不存在 / `status!=='active'`；`403 AUTH-1002`：与本应用无关系（非 super/onlyview 且无 dev/grant 行）；`403` 还用于 `sub` 不匹配路径。
- `globalRole`：`platform_member` 且有建设权行 → `platform_developer`。
- `standing.developer = super || 有 integration_developer 行`；`standing.grant = super || 有 integration_grant 行`。

### 5. 批量拉账号画像（每日 02:00 全量）
`GET /api/v1/integrations/{systemId}/accounts/profile-batch?cursor=&limit=` · `x-service-token`
```json
// 200
{ "accounts":[ /* 同第 4 条 ProfileView */ ], "nextCursor": "ou_last_or_null", "meta":{ "traceId":"..." } }
```
- 范围：本应用有动作权限行的账号 ∪ 全部管理员/观察者 ∪ 停用/离职账号；`limit` 默认 200 上限 500；按 `identityKey` 升序；`nextCursor` 为空即拉完；**空结果合法**（空数组，不 404）。
- 用 `status` 发现离职/停用 → 冻结本地会话、清空权限；重跑幂等。

### 6. 角色回传（全量覆盖）
`POST /api/v1/integrations/{systemId}/role-report` · `x-service-token`（`sub===systemId`）
```json
// 请求
{ "accounts":[ { "identityKey":"ou_xxx", "roles":["主管"], "dept":"生产部" } ],
  "reportedAt":"2026-12-18T10:00:00Z" }
// 200
{ "accepted": 1, "meta": { "traceId":"..." } }
```
- 事务内先删该应用全部快照再插入（**全量、禁止增量**）；重复 `identityKey` 以最后一条 `roles` 为准、`dept` 空沿用前值。
- Zod 校验失败 400 `INTEG-2013`；`sub` 不匹配 403 `AUTH-1002`。
- 三触发：登录单拉映射后 / 每日 02:00 全量映射后 / 本地角色变更后即时。

### 7. 维护信号
`GET /api/v1/integrations/{systemId}/maintenance` · `x-service-token`（`sub===systemId`，否则 401 `AUTH-1001`）
```json
// 200
{ "maintenance": false, "maintenanceUntil": null, "meta": { "traceId":"..." } }
```
> 现状：hub 无路由写 `maintenance_until`，仅靠 lock 不会返回 `true`；应用侧以本地维护开关兜底（见 `adapter-spec.md` §7）。部署脚本 `scripts/deploy.sh --停机` 会在停旧容器前调用应用 `POST /api/ops/maintenance {on:true, until}` 切维护态，健康检查通过并回调后切回。

### 8. 应用状态查询
`GET /api/v1/integrations/{systemId}/status` · `x-service-token`（本应用）**或** Web 会话
```json
// 200
{ "systemId":"qms", "status":"staging", "statusBeforeInterrupt":null,
  "lastProbe": { }, "lockedAt":null, "lockedBy":null, "lockReason":null,
  "maintenanceUntil":null, "meta":{ "traceId":"..." } }
```
`status` 取值：`registered / developing / staging / review / release / prod / locked / invalid / frozen`。

### 9. 部署结果回调
`POST /api/v1/integrations/{systemId}/deploy-report` · `x-service-token`（`sub===systemId`，否则 403 `AUTH-1002`）
```json
// 请求
{ "commit":"abc1234", "env":"sandbox", "contractVersion":"contract-r3",   // 以 GET /meta 的 contractVersion 为准
  "result":"success", "step": null, "log": null }
// 失败时：{ "commit":"...", "env":"sandbox", "contractVersion":"contract-r3",
//           "result":"failed", "step":"check", "log":"<尾部 ≤4096 字符>" }
// 200
{ "systemId":"qms", "env":"sandbox", "seq":1, "commit":"abc1234",
  "result":"success", "status":"staging", "anchorState":"latest", "meta":{ "traceId":"..." } }
```
- `contractVersion` 必须匹配 `/^contract-r\d+$/`；`env ∈ {sandbox, prod}`；`result ∈ {success, failed}`；`step` 字符串或数字（可选）；`log` 截尾 4096。
- `x-ops-token` 受控通道（locked + env=prod）：只记日志，不解锁/不写槽位，应用不用。
- 状态转移见 `adapter-spec.md` §8。

### 10. 代理读外部源（消费）
`GET /api/v1/integrations/{src}/{entity}?lastModifiedAtFrom=&createdAtFrom=&limit=&cursor=` · `x-service-token`
```json
// 200 · 例：src=kingdee, entity=orders
{ "data": { "items":[ { "FID":"...", "FBillNo":"SO-1", "FDate":"...", "FModifyDate":"..." } ],
            "total": 120, "cursor": "..." },
  "meta": { "traceId":"..." } }
```
- 只接受 GET；`limit` 缺省 50、上限 500；`cursor` 为上游游标透传。
- 现有可读资源：`kingdee.orders`、`wms.inventory-snapshot`。
- 他方读应用 own 资源（`owner_kind='app'`）：`GET /api/v1/integrations/{providerSystemId}/{seg}`，需消费方被授予 `integration_app_read_grant`（单向只读）；`GET /api/v1/integrations/{systemId}/{seg}` 一个 `{systemId}` 可以是源编码或应用 systemId。

### 11. 代理写外部源（回写）
`POST /api/v1/integrations/{src}/{entity}` · `x-service-token`
```json
// 请求 · 例：src=wms, entity=logistics-order；body 只能含契约 upstream.params 列出的参数名
{ "orderNo":"SO-1", "sku":"SKU-001", "qty": 10 }
// 200
{ "data": { "id": 9001 }, "meta": { "traceId":"..." } }
```
- HTTP 方法必须是 POST；缺/多/类型不符 → 400 `INTEG-2013`；SQL 在契约里，调用方永不传 SQL。
- 现有可写资源：`wms.logistics-order`（params `orderNo:string / sku:string / qty:number`）。
- 探针口径：body 含 `__probe_` 字符串参数时 hub 单事务执行后 ROLLBACK。

### 12. 代理错误语义（读/写共用）
| 场景 | HTTP | bizCode | 说明 |
|---|---|---|---|
| 无/坏 token | 401 | `AUTH-1001` | 换票再试 |
| 未勾该源或该方向 | 403 | `AUTH-1002` | `details:{reason:'denied', resource, direction}` |
| 方法不符（读用 POST / 写用 GET） | 400 | `INTEG-2013` | — |
| 资源不存在 / 源停用 | 404 | `INTEG-2010` | — |
| 连接器能力开关关闭 | 503 | `INTEG-2006` | `db_readonly_connector_enabled` / `db_write_connector_enabled` |
| 源熔断 | 503 | `INTEG-2011` | 带 `Retry-After`，`details:{retryAfterS, source}` |
| 上游异常 | 502 | `INTEG-2001` | `details.upstreamCode`: `BAD_JSON`/`CONNECT_FAILED`/`HTTP_xxx` |
| 限流 | 429 | `RATE-5001` | 带 `Retry-After` |

---

## 二、应用必须对外暴露的接口（hub 探针 / 代理 / 浏览器 → 应用）

| 方法与路径 | 谁调用 | 断言 / 要求 |
|---|---|---|
| `GET /healthz` | 探针（直连，无 token，3s 超时，每 60s） | 200 `{"ok":true}`；不查库不查外部 |
| `GET /integrations/{systemId}/{seg}?since=&limit=` 或 `?cursor=&limit=` | 探针 + hub 代理（直连无 token） | 200 `{"data":{"items":[...],"total":N,"cursor":"<非空>"}}`；第二段 `items ≤ max(total, firstItems)` 且新 `cursor ≠` 第一段（空页也必须换新值） |
| `POST /integrations/{systemId}/{seg}` | 探针（sandbox 轮）+ hub 代理 | 200 `{"data":{"id":...}}`；容忍任意字段（`{probe:"__probe_...", marker:"__probe_"}`）；维护窗口 503 |
| `GET /`（+ `#ticket=<jwt>` 入口） | 用户浏览器 | 解析 fragment → 验签 → `redeem` → 建本地会话 → `history.replaceState` 清 fragment；失败跳失效页；`appCount>1` 才显示「返回平台」 |
| `GET /api/maintenance`（示例路径） | 应用前端轮询 | 返回 `{maintenance, maintenanceUntil, approxSeconds, message}`；**不写死** |
| `POST /api/ops/maintenance`（示例路径） | 部署脚本 | 一键切维护开关（`{on:true|false, until?, reason?}`）；`APP_OPS_TOKEN` / `x-app-ops-token` 或本机 IP 限制 |
| 业务写 API（`POST/PUT/PATCH/DELETE`） | 应用前端 | 维护窗口内 503 `MAINTENANCE`；读 API 不受影响 |

管道接口为什么不在应用侧验 token：探针直连不带 token 且要求 2xx，鉴权在 hub 代理层完成（`adapter-spec.md` §3.1）。

---

## 三、平台侧管理接口（管理员 / 开发者 / 运维用，Web 会话或运维令牌）

> 应用代码**不需要**调这些；列出来是为了并行开发时知道找谁办、办什么。

### 应用与需求（Web 会话）
| 方法与路径 | 谁 | 说明 |
|---|---|---|
| `POST /api/v1/admin/systems` | 管理员 | 创建应用 `{systemId, name, summary?, usageDepartment:{id,name}, developerAccountIds?:[uuid]}`；`systemId` 格式/保留字/唯一校验；响应不含密钥 |
| `GET /api/v1/integrations` | 会话 | 应用列表 |
| `GET /api/v1/integrations/:systemId` | 可读会话 | 应用详情（状态、进度、成员、源授权、凭证状态、提交/迭代/审计） |
| `POST /api/v1/integrations/:systemId/requirement` | 建设权/管理员 | 提交需求审批包 `{docs:{prd,tech,db,api:{name?,content}}, entities:[{name, meaning?, seg}]}`；只收 `.md`；实体名冲突 400 `INTEG-2013`；已通过再提 409 `INTEG-2009` |
| `GET /api/v1/admin/approvals/requirements` | 管理员/观察者/有建设权 | 需求审批队列 |
| `POST /api/v1/admin/approvals/requirements/:systemId/decision` | 管理员 | `{decision:'approved'|'rejected', reason?}`；通过→bump 契约+写 ownership/resources+生成开工包+`developing`；驳回必带 reason |
| `GET /api/v1/integrations/:systemId/kickoff` | 可读会话 | 开工包 A/B/C（`registered` 或未发开工包 409 `INTEG-2009`；首出含密钥） |
| `POST /api/v1/integrations/:systemId/kickoff/regenerate` | 管理员/建设权 | 重出免密钥版，`kickoff_rev+1` |
| `GET /api/v1/integrations/:systemId/env` | 管理员/建设权 | 返回五行 `.env` 纯文本（`registered` 前或吊销后 409 `INTEG-2009`） |
| `PUT /api/v1/integrations/:systemId/sources/:sourceId` | 管理员/建设权 | `{canRead?, canWrite?}` 勾源；`canWrite` 需源 `access_mode='read_write'`；未勾方向 403 |
| `PUT /api/v1/integrations/:systemId/app-grants/:providerSystemId` | 管理员/建设权 | `{canRead?}` 勾「可读的业务应用」（他方读，单向只读，不能勾自己） |
| `PUT /api/v1/integrations/:systemId/no-source-declaration` | 管理员/建设权 | `{declared:boolean}` 声明不消费外部源（勾源后自动清除） |
| `PUT /api/v1/admin/action-permissions` | 管理员 | `{accountId, systemId, actionCode:'integration_developer'|'integration_grant', op:'grant'|'revoke'}` |
| `GET /api/v1/integrations/:systemId/members` | 可读会话 | 成员与动作权限 |
| `POST /api/v1/admin/systems/:systemId/freeze` / `unfreeze` | 管理员 | 冻结 / 解冻（冻结期间拒绝部署 409 `INTEG-2012`、不签票据） |

### 凭证（Web 会话）
| 方法与路径 | 谁 | 说明 |
|---|---|---|
| `POST /api/v1/integrations/:systemId/credential/reveal` | 管理员/建设权/观察者 | 查看明文（每应用每小时 10 次限流 `RATE-5001`；审计）→ `{systemId, clientId, secret, fingerprint, status:'single'|'dual'|'revoked', prevSecretExpiresAt, rotatedAt}` |
| `POST /api/v1/integrations/:systemId/credential/rotate` | 管理员/建设权 | `{force?}`（`force` 仅管理员）；双值并存 7 天；返回新 `secret`、`prevSecretExpiresAt`、`dualDays` |
| `POST /api/v1/integrations/:systemId/credential/revoke` | 管理员 | `{confirmSystemId}` 需与路径一致，二次确认；吊销后需 `reissue` |
| `POST /api/v1/integrations/:systemId/credential/reissue` | 管理员 | 重新签发单值 → `{systemId, secret, fingerprint, status:'single'}` |

### 部署、探针与运维
| 方法与路径 | 谁 | 说明 |
|---|---|---|
| `POST /hooks/:systemId` | 代码托管 webhook | 验 `X-Hub-Signature-256`（`whs_`）；只收 sandbox（`env=prod` 400 `INTEG-2013`）；验签失败 401 `AUTH-1001`；冻结 409 `INTEG-2012`；返回 `{accepted:true, systemId, commit, env:'sandbox', mode:'webhook'}` |
| `POST /api/v1/integrations/:systemId/deploy/retry` | 管理员/建设权 | `{env?}` 同槽位同 commit 重跑（不跳号）；部署机不可达标 `result=failed` |
| `POST /api/v1/integrations/:systemId/recovery-deploy` | 管理员/建设权 | 仅 `invalid` 且来源 prod 可发起恢复部署（用 `sandbox_commit`） |
| `POST /api/v1/integrations/:systemId/deploy` | 管理员/建设权 | 常规迭代发起部署（仅 `prod` 且有已批准 regular 迭代；自动 `locked` → 调度 `env=prod`；失败回滚解锁→`prod`） |
| `POST /api/v1/integrations/:systemId/probe/retry` | 管理员/建设权 | 同 commit 重跑一轮沙箱探针 → `{snapshot, allPassed, passed, failed}` |
| `GET /api/v1/integrations/:systemId/probe` | 可读会话 | 最近一轮探针快照 `{snapshot, commit, status}` |
| `GET /api/v1/integrations/:systemId/calls` | 可读会话 | 该应用的业务调用（非探针）；query `from/to/resourceCode/accessMode/status/traceId` |
| `POST /api/v1/integrations/:systemId/lock` | 运维令牌或管理员会话 | `{reason}`（必填）`prod/staging → locked`，记 `status_before_interrupt/locked_at/locked_by/lock_reason`；幂等返回 `alreadyLocked`；应用令牌 403 `AUTH-1002`；仅 prod/staging 可锁，否则 409 `INTEG-2009` |
| `POST /api/v1/integrations/:systemId/unlock` | 运维令牌或管理员会话 | 按最近探测结果回落 |
| `GET /api/v1/integrations/:systemId/maintenance` | 应用令牌（本应用）/ 会话 | 维护信号（见上） |
| `GET /api/v1/integrations/:systemId/status` | 应用令牌（本应用）/ 会话 | 状态（见上） |
| 运维命令行 | `scripts/hub-ops.sh`（集成中心侧脚本，不在本仓） | `lock|unlock|status <systemId> [reason]`、`ops-token [--rotate]`、`health`；`HUB_BASE_URL` 默认 `http://127.0.0.1:3100`，`HUB_OPS_TOKEN` |

### 迭代与上线（Web 会话；开发者在应用详情/上线进度里操作）
| 方法与路径 | 说明 |
|---|---|
| `POST /api/v1/integrations/:systemId/iterations` | 提交版本迭代申请（常规/大版本评估） |
| `POST /api/v1/integrations/:systemId/iterations/:id/resubmit` | 驳回重提 |
| `POST /api/v1/integrations/:systemId/version-submissions` | 提交版本源码（tag/commit） |
| `GET /api/v1/admin/approvals/iterations` · `POST .../iterations/:id/review` · `POST .../iterations/:id/decision` | 审批台：评审 / 拍板（常规 / 大版本） |
| `PUT /api/v1/integrations/:systemId/golive/cases` · `POST .../golive` · `POST .../final-acceptance` | 上线进度：填用例 / 提交上线 / 请求最终验收 |
| `GET /api/v1/admin/approvals/golive` · `POST .../golive/:systemId/decision` · `GET|POST /api/v1/admin/systems/:systemId/golive` | 管理员上线审批与上线令调度 |
| `POST /api/v1/tickets/issue` | 平台卡片点击签票（Web 会话；见一·3） |

### 平台元信息 / 健康（公开）
| 方法与路径 | 说明 |
|---|---|
| `GET /healthz` | hub 自身健康 `{"ok":true}` |
| `GET /meta` | `{contractVersion, compatibleSince, breakingChanges:[], deployedCommit}`（`check:hub` 用） |
| `GET /jwks` · `GET /.well-known/jwks.json` | 公钥集（票据 / 应用令牌验签） |
| `GET /api/v1/admin/overview` · `GET /api/v1/admin/audit` · `GET /api/v1/admin/settings` 等 | 平台管理台接口（管理员/观察者） |

### 账号与登录（平台自身；业务系统不用实现）
`POST /api/v1/auth/password-login`、`GET /api/v1/auth/feishu/start|callback`、`POST /api/v1/auth/logout`、`GET /api/v1/me`、`POST /api/v1/admin/accounts/sync-feishu`、`POST /api/v1/admin/accounts`、`PATCH /api/v1/admin/accounts/:accountId` 等。业务系统**不写登录/密码/会话表**。

---

## 四、curl 速查（本地示例）

```bash
export HUB=http://127.0.0.1:3100
SYS=qms
SECRET='hsk_...'   # 从 .env 读，不要写进脚本提交

# 1) 换应用令牌
TOKEN=$(curl -sS -X POST "$HUB/api/v1/integrations/token" \
  -H 'content-type: application/json' \
  -d "{\"client_id\":\"$SYS\",\"client_secret\":\"$SECRET\"}" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).access_token))")

# 2) 单拉画像
curl -sS -H "x-service-token: $TOKEN" \
  "$HUB/api/v1/integrations/$SYS/accounts/<identityKey>/profile"

# 3) 批量画像
curl -sS -H "x-service-token: $TOKEN" \
  "$HUB/api/v1/integrations/$SYS/accounts/profile-batch?limit=200"

# 4) 角色回传（全量覆盖）
curl -sS -X POST "$HUB/api/v1/integrations/$SYS/role-report" \
  -H "x-service-token: $TOKEN" -H 'content-type: application/json' \
  -d "{\"accounts\":[{\"identityKey\":\"<identityKey>\",\"roles\":[\"主管\"],\"dept\":\"生产部\"}],\"reportedAt\":\"$(date -u +%FT%TZ)\"}"

# 5) 部署结果回调
curl -sS -X POST "$HUB/api/v1/integrations/$SYS/deploy-report" \
  -H "x-service-token: $TOKEN" -H 'content-type: application/json' \
  -d "{\"commit\":\"$(git rev-parse --short HEAD)\",\"env\":\"sandbox\",\"contractVersion\":\"contract-r3\",\"result\":\"success\"}"

# 6) 维护信号 / 状态
curl -sS -H "x-service-token: $TOKEN" "$HUB/api/v1/integrations/$SYS/maintenance"
curl -sS -H "x-service-token: $TOKEN" "$HUB/api/v1/integrations/$SYS/status"

# 7) 代理读金蝶销售订单 / 写 WMS 物流单
curl -sS -H "x-service-token: $TOKEN" "$HUB/api/v1/integrations/kingdee/orders?limit=5"
curl -sS -X POST "$HUB/api/v1/integrations/wms/logistics-order" \
  -H "x-service-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"orderNo":"SO-1","sku":"SKU-001","qty":10}'

# 8) 兑换票据（公开）
curl -sS -X POST "$HUB/api/v1/tickets/redeem" -H 'content-type: application/json' \
  -d '{"ticket":"<jwt>"}'

# 9) 契约自检（本仓）
HUB_BASE="$HUB" npm run check:hub
```

## 五、状态与错误码速记

- 应用状态：`registered`（创建后）→ `developing`（需求审批通过+开工包）→ `staging`（沙箱部署成功）→ `review` → `release` → `prod`；异常：`locked`（上锁/迭代部署中）、`invalid`（契约不兼容，回落需 `contractVersion ≥ compatibleSince`）、`frozen`（冻结）。
- 错误码全集表见 `adapter-spec.md` §10.1；**业务侧不自造错误码**。
- 所有失败回包都带 `meta.traceId`，在平台「应用详情 → 调用与日志」或 `GET /api/v1/integrations/:systemId/calls?traceId=...` 可查完整链路。
