# 业务系统接入集成中心 · 必须遵守的规范

> 适用对象：并行开发的业务/专业系统（QMS、注塑车间品质机修、客户订单系统等）。
> 配套交付：本仓即脚手架（**https://github.com/OneLeapHub/scaffold**）、对接 API 明细 `./adapter-api.md`、参考客户端 `src/hub-client.mjs`。
> 本文件在集成中心仓库 `docs/` 与脚手架仓 `docs/` 各有一份同版。
> 契约包真源：**https://github.com/OneLeapHub/contracts**（按 `contract-r{n}` tag 拉取，tag 与平台 `GET /meta` 返回的 `contractVersion` 一致）。
> 一句话边界：**专业系统开发者只面对「自己的代码、自己的数据库、集成中心发的凭证与域名」；不碰服务器 IP/端口/反代/证书/目录，平台不建业务库。**

---

## 1. 接入流程与状态（谁做什么）

| 步骤 | 动作 | 谁做 | 接口 / 位置 |
|---|---|---|---|
| 1 | 创建应用（定 `systemId`） | 平台管理员 | `POST /api/v1/admin/systems`（或 Web「新建应用」） |
| 2 | 提交需求审批包：四份 Markdown（prd/tech/db/api）+ 实体申报 `entities:[{name, meaning, seg}]` | 开发者（有建设权） | `POST /api/v1/integrations/:systemId/requirement` |
| 3 | 审批通过 → 平台自动 bump 契约（写 `ownership.json` / `resources.json`）、生成 own 实体资源、生成开工包，`registered → developing` | 管理员 | `POST /api/v1/admin/approvals/requirements/:systemId/decision` |
| 4 | 取开工包：A（给 agent）/ B（五行 `.env`）/ C（部署机步骤）；B 落盘 `.env` 不进对话 | 开发者 | `GET /api/v1/integrations/:systemId/kickoff` 或 `GET /api/v1/integrations/:systemId/env` |
| 5 | 装契约包（只读，覆盖 `contracts/` 整目录，**装包即锚定**）+ 落盘 `.env` + 以脚手架为起点开发 | 开发者 | 见 `../README.md` |
| 6 | 应用详情按方向勾数据源（拉取=read、回写=write；未勾 403） | 管理员/建设权 | `PUT /api/v1/integrations/:systemId/sources/:sourceId {canRead, canWrite}` |
| 7 | 部署沙箱：`scripts/deploy.sh env=sandbox --commit <sha>` → 五步 + 回调 `deploy-report`，成功 `developing → staging`，自动触发探针 | 部署机（webhook 自动） | 见 §8 |
| 8 | 看探针结果（探活、游标增量、写入返回 id、他方读、消费链路正负路径） | 开发者 | `GET /api/v1/integrations/:systemId/probe` |
| 9 | 联调自验（第 5 步）：逐条用例 + 固定项「验身份全链路」五段全绿 | 开发者 | 进度链第 5 步 |
| 10 | 提交版本源码（打 tag）→ 提交上线 → reviewer 审批 → 上线令调度 | 开发者/管理员 | 迭代与上线审批 |
| 11 | 上线（首次/常规滚动；大版本停机见 §7）+ 收口 | 平台 | — |

### 1.1 systemId 命名规则（只有管理员能创建，创建后不改名、不复用）

- 正则：`^[a-z][a-z0-9-]{0,22}[a-z0-9]$` —— **2–24 位**，首字符小写字母，仅含小写字母 / 数字 / 连字符，末位不能是连字符；下划线不允许（要当 DNS 子域标签，上限受单标签 63 字符约束）。
- 保留字（命中即拒 `INTEG-2013`）：
  - 平台占位：`master / hub / hub-probe / www / admin / api / login / apps / deploy / sandbox / prod`
  - 路由关键字：`token / accounts / role-report / deploy-report / lock / unlock / status / tickets`
  - 已接入源编码：`kingdee / wms / mold`
- `systemId` 同时是：子域前缀（`{systemId}.sandbox.internal` / `{systemId}.internal`）、`client_id`、JWT `sub`。**一经签发不改名不复用**（改历史调用日志、快照、凭证全部对不上）。
- 创建后一律 `registered`；只有需求审批通过 + 开工包生成才 `developing`。冻结 `frozen` 期间拒绝部署执行（`INTEG-2012`）、不签发票据、不能提交需求。

### 1.2 实体命名与授权面

- 实体名（`ownership.json` 的 `name`）全局唯一，不能与其他应用或已接入源重名（提交时先判，审批再判）。
- `seg` 为该实体对外资源段：`^[a-z][a-z0-9-]{0,30}$`（小写字母/数字/连字符）。
- 审批通过后平台自动生成资源：`{code:"${systemId}.${seg}", accessMode:'read', ownerKind:'app', owner:systemId, upstream:{kind:'app', path:'/integrations/${systemId}/${seg}'}}`，并同步 `integration_resource`。
- 这些实体就是你的**授权面**：按 `contracts/ownership.json` 里 `owner.kind='app' && owner.code=systemId` 的实体实现接口，不用另申报、不改契约文件。

---

## 2. 凭据与 `.env` 规矩

开工包 B 块**只有五行**，没有 `NODE_ENV`，没有契约版本行：

```
HUB_BASE=<平台地址，如 http://127.0.0.1:3100 或 https://hub.internal>
HUB_SYSTEM_ID=<systemId>
HUB_CLIENT_ID=<systemId>
HUB_CLIENT_SECRET=<hsk_ 开头的应用凭证>
HUB_DEPLOY_WEBHOOK_SECRET=<whs_ 开头的 webhook 签名密钥>
```

- **只从服务端 `.env` 读**。不进前端、不进日志、不进代码、不进 README、不进对话、不进 git（`.gitignore` 必须含 `.env`）。
- 沙箱与生产**共用一把凭证**，上线不换钥匙。管理员可查看/强制轮换；开发者可自助轮换（`POST .../credential/rotate`）；轮换后新旧**双值并存 7 天**，期间旧值仍可用，7 天后失效，须在窗口内完成切换；`credential/reveal` 每应用每小时 10 次限流（`RATE-5001`）。
- `GET /api/v1/integrations/:systemId/env` 返回五行文本（`registered` 前或吊销后 409 `INTEG-2009`；吊销后需管理员 `credential/reissue`）。
- `HUB_DEPLOY_WEBHOOK_SECRET` 只用于代码托管平台 webhook 签名校验（`X-Hub-Signature-256` = `sha256=` + HMAC-SHA256(secret, rawBody)）；部署脚本本身用不到它，但 `.env` 要有这一行。
- **源码验收会扫**：无明文 `hsk_` / `whs_` / `client_secret` 硬编码。

---

## 3. 三个必实接口（探针机器验）

探针 runner 直连应用基址（沙箱/生产由槽位决定），**不带任何 hub token** 调下面三个接口，所以应用侧这三个接口对直连不额外鉴权（鉴权与授权在 hub 代理层做，见 §6）。三个接口必须实打实实现，探针断言如下：

### ① `GET /healthz`
- 200，body `{"ok":true}`，**不查库、不查外部**（探活 3s 超时；平台每 60 秒探一次）。

### ② `GET /integrations/{systemId}/{seg}?since=&limit=` / `?cursor=&limit=`
游标增量，**不允许返回全量**（全量会把上游/应用打挂）。路径第二段 `{seg}` 是实体资源段（不是实体名大写）。

探针实际断言（两步）：
1. 取该应用第一个 own 资源（`owner_kind='app' && owner_system_id=systemId`），`seg = code.slice(systemId.length + 1)`。
2. 第一段：`GET ${base}/integrations/${systemId}/${seg}?since=0&limit=50`（5s 超时）→ 响应必须可解析出：
   - 列表：对象 `data.items`（或 `data.rows`、或 `data` 本身为数组、或顶层 `items/rows/records/list`）——推荐 `{"data":{"items":[...],"total":N,"cursor":"..."}}`；
   - `data.rows` 也认；`total` 数字（缺省取列表长度）；
   - `cursor` 必须是**非空字符串**（`data.cursor` / `data.nextCursor` / 顶层 `cursor`）——**第一段没有 cursor 直接失败**。
3. 第二段：`GET ${base}/integrations/${systemId}/${seg}?cursor=<p1.cursor>&limit=50`（5s 超时）→ 要求：
   - 2xx；
   - `items.length ≤ max(第一段 total, 第一段 items.length)`（不能越界/重复全量）；
   - 新的 `cursor` **非空且 ≠ 第一段的 cursor**——**即使没有更多数据，也必须换一个新值**（例：把游标版本/时间戳/序号推进，如脚手架 `v1:<seq>:<stamp>`，`stamp = max(now, lastStamp+1)`）。
- 也支持过滤参数 `lastModifiedAtFrom` / `createdAtFrom`（代理会转发）；`limit` 默认 50、上限 500（超了裁到 500）。
- 管道接口读不受维护窗口影响。

### ③ `POST /integrations/{systemId}/{seg}`
- 写入返回 id：2xx 且 id 位于 `data.id` 或顶层 `id`（字符串或数字）。
- **必须容忍任意字段**：探针（sandbox 轮）每个 own 实体投一行，body 为 `{ "probe": "__probe_${systemId}_${Date.now()}_${i}", "marker": "__probe_" }`。应用不得因未知字段/缺字段 400，必须照常落一条并返回 id。
- 平台只在 hub 的 db-write 侧对 `__probe_` 做强制回滚；**应用侧没有清理口**——探针写入的 `__probe_` 记录会留在应用库里，请自行在业务查询里过滤/定期清理（可按 payload 里 `probe` 字段以 `__probe_` 开头识别）。
- 维护窗口内写 API 拒写（见 §7），探针只在部署成功轮后跑，不会撞上窗口。

### 3.1 口径说明（PRD 自检项 vs 探针实现）

PRD A 块「开发期自检」写「无 token GET `/integrations/...` 期望 401（应用接口自验）」，但探针 runner 是**直连应用、不带 token** 且要求 2xx；**以探针实现为准**：应用侧管道接口开放，不要求 token。该负路径（无 token 401 `AUTH-1001`、未勾方向 403 `AUTH-1002`、带 token 200）由 **hub 代理**（`{HUB_BASE}/api/v1/integrations/{src}/{entity}`）验证，平台自动化测试打的是代理不是应用。若你在应用侧也做了 token 校验，探针会失败——**不要加**。

---

## 4. 应用令牌（x-service-token）规范

### 4.1 换票
`POST {HUB_BASE}/api/v1/integrations/token`，body `{"client_id":"<systemId>","client_secret":"<HUB_CLIENT_SECRET>"}` → 200 `{"access_token":"<EdDSA JWT>","expires_in":900}`。

- 令牌为 EdDSA JWT：`alg=EdDSA`、`kid`、`iss=aud=integration-hub`、`sub=systemId`、`token_use='app'`、`jti`。
- 失败统一 401 `AUTH-1001`（未知系统/错 secret/已吊销/已冻结不区分）；限流 `RATE-5001`（每 `client_id` 60 秒 30 次，**成功即清零**）。
- 不能拿票据当应用令牌：`verifyAppToken` 校验 `token_use`，非 `'app'`（且非 undefined）一律拒。

### 4.2 使用规矩（照抄 `src/hub-client.mjs` 即可）
- **只放 `x-service-token` 头**。`Authorization: Bearer` 在集成中心是**运维令牌通道**，放应用 JWT 会被 403 `AUTH-1003` 拒；`x-ops-token` 是受控部署通道（仅平台运维用），应用不要用。
- 缓存复用：900s 有效，**到期前 60s 提前刷新**；并发请求 **single-flight** 合并成一次换票；业务请求 401 时**强制刷新并只重试一次**，第二次仍 401 就停止返回，不循环。
- 不每请求换票（否则触发限流）。
- 需要应用令牌的接口：`accounts/:identityKey/profile`、`accounts/profile-batch`、`role-report`、`deploy-report`、`maintenance`、`status`（也可 Web 会话）、代理 `GET|POST /api/v1/integrations/{src}/{entity}`。

### 4.3 错误响应统一形状
```json
{ "bizCode": "AUTH-1001", "message": "认证失败", "details": { }, "meta": { "traceId": "<id>" } }
```
`meta.traceId` 必须记入日志/回传给调用方，便于串联「调用与日志」「trace 明细」；排障先给 traceId。

---

## 5. 身份链路三件（不计入必实接口，由第 5 步固定项运行时实证）

### 5.1 验票建本地会话
1. 平台卡片点击 → `POST /api/v1/tickets/issue`（Web 会话）→ 返回 `{systemId, ticket, url, entry:'app_card', appCount, expiresIn, env, meta}`，`url = {appBase}/#ticket=<encodeURIComponent(jwt)>`（fragment 不进 Referer）。
2. 应用入口读 `location.hash` 解析 `#ticket=`。**无论成败都用 `history.replaceState(null,'',location.pathname+location.search)` 清掉 fragment**。
3. 验签：从 `GET {HUB_BASE}/jwks`（或 `/.well-known/jwks.json`）取公钥**离线验签**（`algorithms:['EdDSA']`、`issuer:'integration-hub'`、`audience:'integration-hub'`），校验 `token_use==='ticket'`、`sys===本系统 systemId`。**票据默认 60 秒有效**。
4. 兑换：`POST {HUB_BASE}/api/v1/tickets/redeem {ticket}`（公开端点，不带应用令牌）：
   - `200 {sub, sys, appCount}` → **才建本地会话**；
   - `409` 已兑换/重放 → 文案「登录链接已使用，请从集成中心重新进入」；
   - `410` 已过期 → 文案「登录链接已失效，请从集成中心重新进入」；
   - `400` 签名无效 / 缺 claim → 文案「登录链接无效，请从集成中心重新进入」。
   - 应用侧入口失败时跳 `/ticket-expired`（脚手架示例），不要显示技术错误。
5. `sub` 就是 `identity_key`（企业 = 飞书 user_id，个人 = union_id）。**本地用户表必须以 `identity_key` 为主键或建映射表**，不要另起用户名/工号一套。
6. 登录时**单拉画像**：`GET /api/v1/integrations/{systemId}/accounts/{identityKey}/profile`（`x-service-token`）→ `ProfileView`：
   ```json
   { "identityKey":"ou_xxx", "displayName":"张三",
     "globalRole":"platform_admin_super|platform_admin_onlyview|platform_developer|platform_member",
     "standing":{"developer":true,"grant":false},
     "status":"active|disabled|left",
     "feishu":{"dept":"生产部","title":"主管"} }
   ```
   - 不存在或非 `active` → 404 `INTEG-2010`；与该应用无任何关系（非 super/onlyview 且无 dev/grant 行）→ 403 `AUTH-1002`（**授权缺失不建会话**）。
   - `globalRole` 推导：`platform_member` 且有建设权 → `platform_developer`。
   - `standing.developer = super || 有 integration_developer 行`；`standing.grant = super || 有 integration_grant 行`。
7. 角色映射（**规则由应用自己定**，平台不学你的角色语义、不参与门内判定）：
   - `super` → 应用内管理员；`onlyview` → 只读；
   - `standing.developer` → 应用内最高权限；
   - `standing.grant` → 按应用角色表细分（操作工/主管等）；
   - 其余 → 普通成员。
   （脚手架 `src/identity.ts` 的 `mapProfileToRoles()` 是可改示例。）
8. `appCount > 1` 时才显示「返回平台」入口（只授权 1 个应用时回平台还是它，不显示）。
9. `open_id` 不跨传；不写登录/密码/会话表（身份与票据归 hub，本地只轻映射 `identity_key ↔ 应用内角色`）。

### 5.2 每日 02:00 全量画像
- `GET /api/v1/integrations/{systemId}/accounts/profile-batch?cursor=&limit=`（`x-service-token`）→ `{accounts:[ProfileView...], nextCursor, meta}`。
- 范围 = 本应用有动作权限行的账号 ∪ 全部管理员/观察者 ∪ 停用/离职账号；按 `identityKey` 升序游标分页；`limit` 默认 200、上限 500；**空结果合法**（返回空数组不返 404）；`nextCursor` 为空即拉完。
- 每日 02:00 跑一次（在 hub 24:00 飞书同步之后）；**重跑幂等**（同一份清单重跑结果一致）；**覆盖式重写**本地映射，清单外账号也冻结清角色。
- 发现 `status!=='active'`（disabled/left）→ **冻结本地会话、清空权限**。

### 5.3 角色回传 role-report（全量覆盖、禁止增量）
- `POST /api/v1/integrations/{systemId}/role-report`（`x-service-token`，`sub==路径 systemId` 否则 403 `AUTH-1002`）。
- body：`{"accounts":[{"identityKey":"ou_...","roles":["主管"],"dept":"生产部"}],"reportedAt":"2026-12-18T10:00:00Z"}`（`dept` 可空；Zod 失败 400 `INTEG-2013`）。
- 响应：`{"accepted": <条数>, "meta":{"traceId":"..."}}`。固定项④⑤判据看 `accepted ≥ 1`。
- **全量覆盖**（事务内先删该应用全部快照再插入）：每次必须传本应用全部有角色账号；同一 payload 重复 `identityKey` 以最后一条 `roles` 为准、`dept` 空沿用前面非空值。**做增量会丢数据/被覆盖**。
- **三条触发**（缺一不可）：
  1. 登录单拉映射后；
  2. 每日 02:00 全量映射后；
  3. **本地角色变更后即时回传**（固定项第⑤段验证：本地改角色不重登也能在 hub 看到新角色）。
- 未回传平台会显示「未回传」缺口；这是必选契约。

---

## 6. 调用外部数据源（代理消费）规范

**一律走 hub 代理，禁止直连金蝶/WMS 的地址与库**（WMS 写账号只在集成中心，不会下发给你）。

- 读：`GET {HUB_BASE}/api/v1/integrations/{src}/{entity}?lastModifiedAtFrom=&createdAtFrom=&limit=&cursor=`，`x-service-token`。
  - 只接受 GET；成功包络 `{"data":{"items":[...],"total":N,"cursor":"..."},"meta":{"traceId":"..."}}`；`limit` 缺省 50、上限 500。
  - 现有可读资源：`kingdee.orders`（销售订单，金蝶云星空 `SAL_SaleOrder` 只读）、`wms.inventory-snapshot`（库存快照只读）。
- 写：`POST {HUB_BASE}/api/v1/integrations/{src}/{entity}`，body **只含契约 `upstream.params` 列出的参数名**（缺键/多键/类型不符 → 400 `INTEG-2013`）；成功 `{"data":{"id":...},"meta":{"traceId":"..."}}`。
  - 现有可写资源：`wms.logistics-order`，params `orderNo`(string)/`sku`(string)/`qty`(number)；SQL 固定写在契约里，**调用方永不传 SQL**。
- 方法不符 400 `INTEG-2013`；未勾对应方向 403 `AUTH-1002`；资源不存在/停用 404 `INTEG-2010`；能力开关关 503 `INTEG-2006`；熔断 503 `INTEG-2011` + `Retry-After`；上游异常 502 `INTEG-2001`（原始码在 `details.upstreamCode`）；限流 429 `RATE-5001` + `Retry-After`。
- **不做服务端重试**：失败把 `bizCode/message/traceId` 透传给前端或按业务降级；对 `RATE-5001/INTEG-2011` 按 `Retry-After` 再试。
- 应用 own 资源被他方读：`GET /api/v1/integrations/{systemId}/{seg}`（代理），需消费方被授予 `integration_app_read_grant`（单向只读）；探针身份 `hub-probe` 显式豁免。
- **不做定时全量同步**——只按游标/时间增量拉取。
- 写方向带 `__probe_` 参数或在 probe 身份下，hub 侧单事务执行后强制 ROLLBACK（不留数据）。

---

## 7. 维护窗口接入契约（大版本停机部署必选）

**大版本**（删字段、新增 own 实体、新增调用数据源、改动账号与角色链路等）走**停机部署**；首次上线与常规迭代是滚动更新，不停机。停机部署时用户不能撞上连接失败，必须先看到维护弹窗。应用侧必须做到四条（agent 验收第 5 类读 tag 源码核对）：

1. **前端全局拦截**：读集成中心下发的维护信号（**不是写死开关/时间**），维护窗口内任何操作弹「本次升级业务系统短暂不可用（约 X 秒，若超时请稍候）」——`X` 由信号里的 `maintenanceUntil` 计算（`approxSeconds = ceil((until - now)/1000)`），不写死；超时/无 until 时文案省略秒数。
2. **后端写 API 拒写**：`POST/PUT/PATCH/DELETE` 在窗口内返回 503（可自定义 body，建议 `{ok:false,bizCode:'MAINTENANCE',message,maintenanceUntil}`），**读 API 不受影响**；`/healthz` 不受影响。
3. **提供一眼可切的维护模式开关**，供部署脚本第一步「切维护态」、最后一步「切回」调用。脚手架示例：`POST /api/ops/maintenance {on:true, until}`（设置环境变量 `APP_OPS_TOKEN` 时要求头 `x-app-ops-token`，否则仅本机 IP）；前端轮询 `GET /api/maintenance`。
4. **部署脚本把「切维护态」排在停容器之前**（硬约束）：`切维护态 → reset 到锁定 commit → check:hub → 迁移脚本 → 停旧起新 → deploy-report → 探测 ok → 切回解锁`。

信号来源口径：
- 平台广播：`GET {HUB_BASE}/api/v1/integrations/{systemId}/maintenance`（`x-service-token`）→ `{maintenance, maintenanceUntil, meta}`；`maintenance = status==='locked' && maintenanceUntil > now`。
- **实现现状（需知）**：当前 hub 没有任何路由写 `maintenance_until`（`lock` 只写 `locked_at/locked_by/lock_reason`），所以仅靠 hub lock 不会让 `maintenance=true`。脚手架以**本地维护开关**兜底（`gate.isMaintenance() = 本地开关 ∪ hub 信号`），且开关状态落盘到 `data/maintenance.json`（`APP_MAINTENANCE_STATE_FILE` 可改），停机部署「停旧起新」容器重启后仍保持维护态，直到探测 ok 切回或 `until` 到期自动失效。`scripts/deploy.sh` 已含 `--停机` 参数：**切维护态（第 0 步，排停容器之前）→ 拉代码 → check:hub → 构建 → 停旧容器起新容器 → 健康检查 20s → 回调 deploy-report → 切回维护态**；失败时维护态保持并回调 `result=failed`（step=`0/1/2/3/4/health`），不会切回。`--maint-seconds` 可改维护窗口预估时长（默认 300 秒）。平台后续若补 `maintenance_until` 写入，脚手架无需改。

**不要做**：不把维护开关硬编码为常量、不在前端写死恢复时间、不因维护窗口停掉读 API 或 `/healthz`。

---

## 8. 部署规范：五步脚本 + deploy-report

`scripts/deploy.sh`（脚手架已带）参数 `env=sandbox|prod --commit <sha> [--branch <name>]`；`prod` 必须带 `--commit`；读 `.env`；flock/mkdir 文件锁 `/tmp/hub-deploy-${HUB_SYSTEM_ID}`。五步：

1. `git fetch --prune --tags origin` + `git reset --hard <target>`（`DEPLOY_COMMIT=$(git rev-parse --short HEAD)`）。
2. `npm run check:hub`（失败即中止，带 step）。
3. `npm run build`（或 `build:server`）。
4. `docker compose up -d --build`（无 compose 文件则跳过并记日志）。
5. 成功/失败**都回调** deploy-report（先 curl 换 token，带 `x-service-token`）：成功 `{commit, env, contractVersion, result:"success"}`；失败 `{commit, env, contractVersion, result:"failed", step, log}`（`log` 取尾部 ≤4096）。

**不回调平台只能等 `deploy_report_timeout_s=900s` 判 timeout。**

`POST /api/v1/integrations/{systemId}/deploy-report` 契约：
- 鉴权：`x-service-token` 且 `sub == 路径 systemId`，否则 403 `AUTH-1002`。
- body：`{commit, env:'sandbox'|'prod', contractVersion:/^contract-r\d+$/, result:'success'|'failed', step?:string|number, log?:string}`（Zod 失败 400 `INTEG-2013`）。
- 响应：`{systemId, env, seq, commit, result, status, anchorState, meta}`。
- 状态转移：成功 `sandbox`：`developing→staging`；`release→prod`；`locked` 常规迭代成功解锁→`prod`、失败回滚→`prod` 且 `prod_result='failed'`；`invalid` 回落需 `contractVersion ≥ compatibleSince` 且 `env` 匹配来源（sandbox 只回落 staging 来源、prod 只回落 prod 来源）。
- `x-ops-token` 受控通道（locked + env=prod）：只记日志，不解锁不写槽位（应用侧不用）。
- 槽位：`sandbox_*` / `prod_*` 四列；**commit 不变 seq 不跳**（同 commit 重跑不跳号）；`deploy_log` 截尾 4096。
- 回调成功且 `autoProbeEnabled` 时平台异步触发探针。

**容器规范**：容器内固定监听 3000，`docker-compose.yml` **不写 `ports:`**，固定容器名。脚手架已带 `Dockerfile` + `docker-compose.yml` 模板（容器名 `${HUB_SYSTEM_ID}`，`HOST=0.0.0.0`/`PORT=3000` 写死，不写 `ports:`，数据卷 `./data:/app/data`）；`Dockerfile` 用 `node:24-slim`（glibc，与 lock 的 esbuild 平台包匹配），构建后运行阶段只留生产依赖 + `dist` + `public` + `contracts`。
**webhook（C 块① 人做一次性）**：在代码托管平台配 webhook（Payload URL `https://deploy.internal/hooks/{systemId}`、Secret 复制 `HUB_DEPLOY_WEBHOOK_SECRET`、只 push、只限部署分支、JSON）；平台侧 `POST /hooks/:systemId` 验 `X-Hub-Signature-256`，**只收 sandbox**（`env=prod` 400 `INTEG-2013`），验签失败 401 `AUTH-1001`，冻结应用 409 `INTEG-2012`。

---

## 9. 契约包与 `check:hub`

- `contracts/` 是**只读包**：`ownership.json` / `resources.json` / `meta.json` / `error-codes.json` / `package.json` / `check-hub*.mjs`。**禁止应用修改前三个标准文件**（改了 `check:hub` 必红，也是源码验收第 7 类核对项之一）。
- 契约包真源仓库：`https://github.com/OneLeapHub/contracts`（私有仓，需有读权限）。每次发版在 `contractVersion` 对应 tag 打 tag（以平台 `GET /meta` 返回的 `contractVersion` 为准）。按 tag 拉取并整目录覆盖本项目 `contracts/`：`git clone --depth 1 --branch contract-r{n} https://github.com/OneLeapHub/contracts.git`（把 `{n}` 换成当前平台版本号，或在该 tag 页下载压缩包）；**不要拉 main 上未发布的改动**。
- 发版与契约仓同步：平台审批通过 bump 版本后，会自动把 `contracts/` 提交并打 tag `contract-r{n}` 推到 `https://github.com/OneLeapHub/contracts`（`HUB_CONTRACT_GIT_SYNC=off` 可关）；推送失败不阻断发版（契约文件与发布表已落盘），可在平台「契约版本」页点「同步契约仓」重试。
- 契约版本每次有应用审批通过就自动 bump（`contract-r1 → r2 → …`），与业务系统版本号（`vX.Y.Z`）命名空间不相交。
- 锚点 = 应用仓库 `contracts/package.json` 的 `contractVersion`（**装包即锚，没有手填动作**）。
- `npm run check:hub` 比较锚点与平台 `GET {HUB_BASE}/meta`（或 `--meta <meta.json>`）：
  - 相等或本地更新 → exit 0 放行；
  - `compatibleSince ≤ 锚点 < 最新` → exit 1 + 升级指令（拉新契约包、把 `package.json` 改锁最新、重装）；
  - 锚点 < `compatibleSince` → exit 1 + `breakingChanges` 清单（按清单改代码并改锁最新）。
- 没有 `HUB_BASE` 也没有 `--meta` → 失败。
- 平台契约升级时（别的系统审批了新实体），下次部署前先拉新契约包并改锁最新版本——**新部署必须锚定最新版本**。

---

## 10. 禁止事项清单

- 不写登录、密码、会话表（身份与票据归集成中心）；本地只存 `identity_key ↔ 应用内角色` 轻映射。
- 不在前端/日志/代码/README/git 出现 `HUB_CLIENT_SECRET`、`hsk_`、`whs_`、`client_secret` 明文；不把密钥写进发给 agent 的内容（`.env` 落盘不进对话）。
- 不改 `contracts/` 下三个标准文件；不手填/虚报契约锚点。
- 不做增量 `role-report`；不跳过登录单拉、不跳过每日全量、不在本地角色变更后不回传。
- 不做定时全量同步外部源；只按游标取增量。
- 不直连金蝶/WMS 地址与库；不在应用侧给管道接口加 token 校验（探针无 token 直打）。
- 不自造错误码：一律用 `AUTH-1xxx / INTEG-2xxx / RATE-5xxx`。
- 不把应用令牌放 `Authorization: Bearer`（那是运维通道，会被 403 `AUTH-1003`）。
- 不硬编码维护开关/恢复时间；不在维护窗口停读 API。
- 遗留/风险登记只登记**非阻塞上线**项；阻塞项必须修复后提交。
- 迁移脚本（大版本）三性：**可重复执行、失败即中止、有回滚路径**。

### 10.1 错误码全集（`contracts/error-codes.json`）

| bizCode | HTTP | 含义 |
|---|---|---|
| `AUTH-1001` | 401 | 认证失败（token 缺失/过期/错误/票据问题） |
| `AUTH-1002` | 403 | 无该源或该方向权限 / 无此应用关系 / sub 不匹配 |
| `AUTH-1003` | 403 | 运维令牌无效或角色非 `platform_admin_super` |
| `RATE-5001` | 429 | 限流（带 `Retry-After`） |
| `INTEG-2001` | 502 | 上游异常（`details.upstreamCode`：`BAD_JSON`/`CONNECT_FAILED`/`HTTP_xxx`） |
| `INTEG-2006` | 503 | 平台能力未开通（读写库连接器开关关闭） |
| `INTEG-2007` | 404 | 系统未注册 |
| `INTEG-2008` | 409 | 系统已存在 |
| `INTEG-2009` | 409 | 系统状态不允许该操作 |
| `INTEG-2010` | 404 | 接口/资源/账号不存在或已停用 |
| `INTEG-2011` | 503 | 源已熔断，快速失败（带 `Retry-After`） |
| `INTEG-2012` | 409 | 应用处于 frozen 冻结态，拒绝部署执行 |
| `INTEG-2013` | 400 | 参数不合法 / 写方向请求体不符合契约 |

---

## 11. 上线前固定项「验身份全链路」（五段复合用例，系统预置不可删）

第 5 步联调自验里唯一预置用例，**五段全绿本步才 done**，任一段红整卡红：
1. **真入口验票**：从平台首页应用卡片点进（唯一票据来源；无合成票据通道）→ 落地可用的本地会话；
2. **登录单拉**：登录时调 `profile` 拿到画像；
3. **覆盖式映射**：按映射规则写本地角色（改权限后重登旧角色无残留）；
4. **角色回传**：`role-report` 全量回传 `accepted ≥ 1`；
5. **本地变更回传**：本地改角色后即时回传，hub 快照更新。

之后手动补两条回归用例：变更回归（改一次建设权/使用权 → 重登 → 应用内角色跟着变）与停用回归（账号停用后本地会话冻结、权限清空）。三个必实接口与已勾源代理调用各至少补一条用例。**票据只有真实入口点卡片这一个来源**。

---

## 12. 变更与协作提醒

- 一个 `systemId` 一份 `.env`、一套库、一个应用目录；并行开发多个系统各自独立走第 1~5 步（各自申请 `systemId`、各自审批、各自契约锚点一致到最新）。
- 契约包**每套系统都要整目录装最新**——不是各装各的旧版；`check:hub` 不过不让部署。
- 平台不建业务库：新业务系统自己选库（PostgreSQL/MySQL 等），脚手架 `store.ts` 只是示例。
- 有疑问先看本文件、`adapter-api.md`、`../README.md`；排障先拿 `traceId`。
