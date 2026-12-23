# 业务系统接入脚手架（business-system-scaffold）

> 给并行开发的业务/专业系统用的**最小可运行骨架**：把「接入集成中心」必须实现的东西都先跑起来，你只需把自己的业务逻辑和数据库换进去。
> 仓库：<https://github.com/OneLeapHub/scaffold>（私有仓，已勾选 Template Repository，可作为新业务系统的起点）。
> 配套文档：`docs/adapter-spec.md`（必须遵守的规范）、`docs/adapter-api.md`（对接 API 明细）——两份文档在本仓 `docs/` 下随仓分发。
> 契约包真源：<https://github.com/OneLeapHub/contracts>（按 `contract-r{n}` tag 拉取，tag 与平台 `GET /meta` 的 `contractVersion` 一致）。

## 这包东西是什么

一个**能通过集成中心探针**的最小 Fastify 服务，已内置：

| 能力 | 落点 | 说明 |
|---|---|---|
| 三个必实接口 | `src/server.ts` | `GET /healthz`、`GET/POST /integrations/{systemId}/{seg}` 游标增量读写 |
| 身份链路三件 | `src/identity.ts` + `src/server.ts` | `#ticket=` 验票（JWKS 离线验签 + redeem）→ 单拉 profile → 建会话；`profile-batch` 每日 02:00 全量映射；`role-report` 全量回传（登录 / 每日 / 本地角色变更三触发） |
| 应用令牌 | `src/hub-client.mjs` | `x-service-token` 换票缓存：900s、提前 60s 刷新、并发 single-flight、401 只重试一次 |
| 维护信号 | `src/maintenance.ts` + `public/index.html` | 读 hub 维护信号 + 本地开关；前端全局拦截弹窗；写 API 拒写、读 API 不受影响 |
| 消费外部源 | `src/hub.ts` | 走 hub 代理读 `kingdee.orders`、写 `wms.logistics-order`（不直连金蝶/WMS） |
| 契约自检 | `contracts/` + `package.json` | 装包即锚，`npm run check:hub` 三态判定；**三文件只读，禁止修改** |
| 部署脚本 | `scripts/deploy.sh` | 五步 + 成败都回调 `deploy-report`；`--停机` 带维护窗口（切维护态在停容器之前） |

> 这是**示例实现**不是你的业务系统：`src/store.ts` 的 JSON 文件存储、`mapProfileToRoles()` 的示例角色映射、`/api/orders` 等演示路由都应替换为你自己的实现；但**接口形状、鉴权头、状态码、触发时机不能改**。

## 目录结构

```
scaffold/
├── contracts/               只读契约包（从 OneLeapHub/contracts 的 contract-r{n} tag 拉取覆盖，禁止改）
│   ├── check-hub.mjs / check-hub-core.mjs   npm run check:hub 入口
│   ├── ownership.json / resources.json / meta.json / error-codes.json
│   └── package.json         contractVersion(锚点) / compatibleSince
├── docs/                    规范与 API 明细（adapter-spec.md / adapter-api.md）
├── scripts/deploy.sh        部署五步 + deploy-report 回调（chmod +x）
├── src/
│   ├── server.ts            路由 + 身份链路 + 定时器（核心）
│   ├── config.ts            读 .env 五行，加载配置
│   ├── hub-client.mjs       零依赖参考客户端（换 token / api / redeem）
│   ├── hub.ts               对 hub 的薄封装（profile / role-report / maintenance / 代理读写）
│   ├── maintenance.ts       维护信号 + 本地维护门控
│   ├── identity.ts          票据文案、画像→本地角色映射、会话类型
│   ├── entities.ts          从 contracts/ 读本系统 own 实体（不手填）
│   ├── store.ts             JSON 文件存储（替换为你的业务库）
│   └── server-types.d.ts    hub-client.mjs 的 TS 类型声明
├── public/index.html        演示壳：验票入口、维护遮罩、用户信息、自检按钮
├── tests/scaffold.test.ts   15 个自测（假 hub，不依赖真实平台）
├── .env.example             五行占位样例
├── package.json / tsconfig.json
├── Dockerfile / .dockerignore   容器镜像（多阶段；node:24-slim，构建产物 dist + public + contracts）
├── docker-compose.yml       部署模板：容器内固定 3000、不写 ports:、容器名固定、数据卷 ./data
└── .gitignore               忽略 node_modules/dist/.env/data
```

## 快速开始（本机）

前置：Node ≥ 22（`package.json` 写 `>=24`，Node 22 跑会有 EBADENGINE 警告，功能正常）、npm。

```bash
# 1. 把开工包 B 块（五行）落盘为项目根 .env —— 不要手改、不要提交 git
cp .env.example .env    # 然后把 HUB_* 替换成平台给的真实值

# 2. 装依赖（本环境 npm 官方源不可达，用镜像）
npm install --registry=https://registry.npmmirror.com

# 3. 启动开发服务（默认 0.0.0.0:3000，PORT/HOST 可覆盖）
npm run dev

# 4. 自测 & 类型检查
npm test            # 15 个测试，假 hub，全绿即骨架没问题
npm run typecheck   # tsc --noEmit

# 5. 契约自检（需 HUB_BASE 指向平台）
npm run check:hub   # 期望：✓ check:hub：锚点 <你的版本> 已是最新（平台 <平台当前 contractVersion>）

# 6. 构建与启动产物
npm run build && npm start
```

> 没有真实平台时也能跑 `npm test`（测试里自带假 hub）；`npm run dev` 会因缺 `HUB_*` 报错退出，属预期。

## 接入流程（从 0 到上线）

1. **管理员在集成中心创建应用**：`POST /api/v1/admin/systems`，`systemId` 按规范命名（2–24 位、小写字母开头、仅小写字母/数字/连字符、避开保留字，如 `qms`、`mold-repair`、`injection-quality-repair`）。创建后状态为 `registered`。
2. **开发者提交需求审批包**：`POST /api/v1/integrations/:systemId/requirement`，含四份 Markdown（prd/tech/db/api）+ 实体申报 `entities:[{name, meaning, seg}]`。
3. **管理员审批通过**：`POST /api/v1/admin/approvals/requirements/:systemId/decision {decision:'approved'}` → 平台自动 bump 契约（写 `ownership.json`/`resources.json`，生成 own 实体资源 `{code:"${systemId}.${seg}"}`），生成**开工包**（A 给 agent / B 五行 .env / C 部署机步骤），状态 `registered → developing`。
4. **拿开工包**：平台「开工包」下载，或 `GET /api/v1/integrations/:systemId/env` 取五行文本。把 B 块五行落盘为本项目 `.env`；把最新契约包覆盖到本项目 `contracts/`（**整个目录替换，不要手改文件**）：`git clone --depth 1 --branch contract-r{n} https://github.com/OneLeapHub/contracts.git`（把 `{n}` 换成当前平台 `GET /meta` 返回的 `contractVersion`），或下载该 tag 的压缩包。
5. **以本脚手架为起点**：落盘 `.env` → `npm install --registry=https://registry.npmmirror.com` → 改 `src/store.ts` 为你的业务库、改 `src/identity.ts` 的 `mapProfileToRoles` 为你的角色映射 → `npm test` / `npm run typecheck` / `npm run check:hub`。
6. **部署到沙箱**：`scripts/deploy.sh env=sandbox --commit <sha>`（或平台 webhook 触发）。五步：拉代码 → `check:hub` → 构建 → 起容器 → 成功/失败都回调 `deploy-report`。回调 success 后 `developing → staging`，平台自动触发探针；不回调则等 `deploy_report_timeout_s=900s` 判 timeout。
7. **看探针结果**：`GET /api/v1/integrations/:systemId/probe`（Web 会话）。探针全过 + 固定项「验身份全链路」五段通过 → 后续走版本提交/上线审批（见 `docs/adapter-spec.md` §9）。

## 怎么改造成你自己的系统（替换点）

| 你现在看到的 | 换成什么 | 注意 |
|---|---|---|
| `src/store.ts`（JSON 文件） | 你的业务库（PostgreSQL/MySQL 等） | 保持 `OwnRecord` 的语义：`id` 返回字符串/数字、`seq` 单调递增用于游标、记录 `createdAt/updatedAt` |
| `src/server.ts` 的 `GET/POST /integrations/:systemId/:seg` | 用你自己的库实现同形接口 | 探针断言见 `docs/adapter-spec.md` §3：**每页必须换一个新 cursor**（空页也要换）、POST 容忍任意字段并返回 `id` |
| `src/identity.ts` 的 `mapProfileToRoles()` | 你的角色映射 | 用 `identity_key` 作本地主键/映射键；`globalRole`/`standing` 的映射按规范 §5 |
| `src/server.ts` 的 `/api/auth/ticket`、`/api/me` | 你的验票与会话实现 | 但流程固定：验签→redeem→单拉 profile→建会话→全量回传角色；fragment 用 `history.replaceState` 清掉 |
| `public/index.html` | 你的前端入口 | 保留：全局维护拦截（读 `/api/maintenance`，不写死开关/时间）、`#ticket=` 处理、`showBackToHub` 时才显示「返回平台」 |
| `src/server.ts` 的 `/api/orders`、`/api/logistics-orders` | 你的业务接口 | 调外部源一律走 hub 代理，不直连金蝶/WMS；只传契约声明的参数名 |
| `src/entities.ts` | 一般不用改 | 自动读 `contracts/ownership.json` + `resources.json` 里本系统 own 实体；实体改了换契约包即跟着变 |
| `docker-compose.yml` | **已带模板，一般不用改** | 容器固定监听 3000、**不写 `ports:`**、容器名 `${HUB_SYSTEM_ID}`；`deploy.sh` 第 4 步 `docker compose up -d --build` 直接可用；与 `Dockerfile` 配套（`node:24-slim`，构建后只留生产依赖 + `dist` + `public` + `contracts`） |

改完后**不要动** `contracts/` 三个标准文件（`ownership.json`/`resources.json`/`meta.json`）与 `contracts/package.json` 的 `contractVersion` 锚点——它们只能由平台审批时 bump，应用侧只读；`check:hub` 会拿锚点跟平台比。

## 对真实 hub 联调

- 本机 hub：`HUB_BASE=http://127.0.0.1:3100`（`GET /meta` 返回当前 `contractVersion`）。云端 ECS：`http://8.136.125.31:3100`。
- 需管理员先在本机 hub 创建应用 + 审批需求（会写库和 `contracts/` bump，联调前先确认）。快照自测可用：`GET /api/v1/integrations/:systemId/env` 取五行。
- 手工验证换票：`curl -s -X POST $HUB_BASE/api/v1/integrations/token -H 'content-type: application/json' -d '{"client_id":"<sys>","client_secret":"<hsk_...>"}'` → `{access_token, expires_in}`。**应用令牌只能放 `x-service-token` 头**；`Authorization: Bearer` 是运维令牌通道，放了会被 403 `AUTH-1003`。
- 探针直打你的 `/integrations/{systemId}/{seg}` **不带任何 hub token**（鉴权在 hub 代理侧完成）；所以本脚手架这两个管道接口**对直连不鉴权**（见下节说明）。

## 几处必须知道的口径差异与实现现状

1. **管道接口要不要鉴权**：PRD A 块「开发期自检」写「无 token GET `/integrations/...` 期望 401（应用接口自验）」，但平台探针 runner（`src/proxy/probe-runner.ts`）是**直连应用基址、不带任何 token** 调 `GET/POST /integrations/{systemId}/{seg}`，要求 2xx。**以探针实现为准**：脚手架管道接口开放（不要求 token），鉴权与授权在 hub 代理层（`AUTH-1001/1002`）做；「无 token 401」的负路径由 hub 代理验证，不在应用侧。
2. **维护信号 `maintenance=true` 目前无法由 hub 触达**：hub 的 `maintenance` 路由按 `status==='locked' && maintenance_until > now` 判定，但当前 hub 没有任何路由写 `maintenance_until`（`lock` 只写 `locked_at/locked_by/lock_reason`，仅在 unlock/deploy unlock 时清空）。因此脚手架用**本地维护开关** `POST /api/ops/maintenance {on:true, until}` 覆盖（`gate.isMaintenance()` 读「本地开关 ∪ hub 信号」）；大版本停机部署时由部署脚本首尾调用。`scripts/deploy.sh` 已带 `--停机` 参数：第 0 步先切维护态（排在停容器之前）→ 拉代码 → check:hub → 构建 → 停旧起新 → 健康检查通过 → 回调 deploy-report → 切回维护态；失败时维护态保持不回切（硬约束），`--maint-seconds` 可改窗口时长（默认 300 秒）。本地开关落盘 `data/maintenance.json`，容器重启后维护态不丢。平台若后续补 `maintenance_until` 写入能力，脚手架无需改动。
3. **本地维护开关的访问控制**：`POST /api/ops/maintenance` 若设置环境变量 `APP_OPS_TOKEN` 则要求头 `x-app-ops-token` 匹配；未设置时只允许本机 IP（`127.0.0.1/::1/::ffff:127.0.0.1`）。生产请设置 `APP_OPS_TOKEN`。
4. **`deploy.sh` 的 compose 依赖**：「容器内固定监听 3000、compose 不写 `ports:`、固定容器名」是上线要求；脚手架已带 `docker-compose.yml` + `Dockerfile`（容器名取 `${HUB_SYSTEM_ID}`，容器内 `HOST=0.0.0.0`/`PORT=3000` 写死，数据卷 `./data:/app/data`，不写 `ports:`）。`deploy.sh` 第 4 步检测到 compose 文件即执行 `docker compose up -d --build`（本地无 docker 时仍会回退成「跳过并记日志」）。若要和 Caddy 容器按容器名互通，把 `docker-compose.yml` 末尾注释里的网络段取消注释并按部署机实际网络名填。
5. **`.env` 只有五行**：`HUB_BASE/HUB_SYSTEM_ID/HUB_CLIENT_ID/HUB_CLIENT_SECRET/HUB_DEPLOY_WEBHOOK_SECRET`，没有 `NODE_ENV`、没有契约版本行。沙箱与生产**共用一把凭证**，上线不换钥匙；凭证只在服务端 `.env` 读，不进前端/日志/代码/README/git。本脚手架额外的 `APP_*`、`PORT`/`HOST`/`LOG_LEVEL` 都是可选本地配置，不属于五行。
6. **npm 源**：本环境 `registry.npmjs.org` 超时，统一 `--registry=https://registry.npmmirror.com`。

## 脚手架自带的自测（15 个）

`tests/scaffold.test.ts` 用假 hub（Fastify + jose EdDSA 密钥对）覆盖：healthz；游标首段 2 条 + cursor、二段 `items ≤ max(total, items.length)` 且 cursor 不等于首段；POST 返回 `data.id` 且容忍 `__probe_` 字段；未知实体 404 `INTEG-2010`；验票 200→`sub='u_dev'`、`appCount 2`、`showBackToHub true`、`roles ['应用管理员']`、`reported 1`；重放 409/replayed、过期 410/expired、坏票 400/bad_sig、无票 no_ticket；`dailySync` mapped 3 accepted 2、u_grant roles `['操作工']`、u_left frozen、幂等重跑；本地角色变更 PUT 后 `reported 2`；维护信号 true 时 `/api/maintenance` 返回 true 且 `approxSeconds>0`、`POST /api/logistics-orders` 503 `MAINTENANCE`、`/healthz` 与管道 GET 200；本地开关 on→管道 POST 503、off 恢复；登录后 `/api/orders?limit=5` 返回 `FBillNo SO-1` + `traceId trace-kd-1`；`POST /api/logistics-orders` 只透传 `{orderNo,sku,qty}` 且返回 id 9001。

## 常用命令速查

```bash
npm run dev            # tsx watch 开发
npm test               # vitest run
npm run typecheck      # tsc --noEmit
npm run check:hub      # 契约三态自检（需 HUB_BASE）
npm run build          # tsup 打包到 dist/server.js
npm start              # node dist/server.js
scripts/deploy.sh env=sandbox --commit <sha>   # 部署 + 回调 deploy-report
scripts/deploy.sh env=prod --commit <sha>      # 上线（必须带审批锁定的 commit）
scripts/deploy.sh env=prod --commit <sha> --停机  # 大版本停机部署（切维护态→停旧起新→健康检查→回调→切回）
```
