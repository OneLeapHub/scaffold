# 业务系统接入集成中心 · 容器镜像（多阶段构建）
# 平台口径：容器内固定监听 3000，由 docker-compose.yml 的 environment 写死；对外不暴露端口，经 Caddy 按容器名反代。
#
# 基础镜像用 node:24-slim（Debian/glibc）：package-lock 里 esbuild 的平台包只锁了 glibc 版
# （@esbuild/linux-x64），换 alpine（musl）会在 npm ci 时缺 @esbuild/linux-x64-musl 而构建失败。
ARG NODE_IMAGE=node:24-slim

# ---------- 构建阶段：装全量依赖（含 tsup / typescript）→ 打包 dist/ ----------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# ---------- 运行阶段：只留生产依赖 + dist + public + contracts ----------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app
# 只装 dependencies（fastify / jose）；dist/server.js 把它们外置 import，必须装
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# 构建产物与运行时只读资源（projectRoot 由 dist/ 上推一级 = /app）
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY --from=build /app/contracts ./contracts
# 数据目录先建好（JSON 存储默认 /app/data/store.json；compose 里挂 ./data:/app/data）
RUN mkdir -p /app/data
# 仅文档性声明，不代表对外发布端口（对外由 Caddy 子域反代）
EXPOSE 3000
CMD ["node", "dist/server.js"]
