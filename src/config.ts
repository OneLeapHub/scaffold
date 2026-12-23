// 运行配置：只从环境变量（项目根 .env，五行 HUB_* + 本应用自身配置）读取。
// 约定：不硬编码任何 secret；HUB_CLIENT_SECRET 只允许在服务端使用。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(here, '..');

// 本地开发自动读项目根 .env（不覆盖已有 env；生产容器用真实环境变量）
try {
  const envPath = path.join(projectRoot, '.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
} catch {
  // 忽略 .env 读取异常
}

export interface ScaffoldConfig {
  host: string;
  /** 容器内固定监听 3000（部署模板写死，不对开发者暴露端口） */
  port: number;
  hubBase: string;
  systemId: string;
  clientId: string;
  clientSecret: string;
  /** 本地会话签名/存储用（脚手架示例用内存 Map；正式实现请换持久化会话表） */
  sessionCookie: string;
  /** 维护信号轮询间隔（毫秒；0 = 关闭轮询，仅按请求实时查询） */
  maintenancePollMs: number;
  /** 实体/游标存储文件（脚手架用本地 JSON 文件模拟持久化；正式实现换成你的业务库） */
  dataFile: string;
  /** 只读契约包目录（默认项目根 contracts/；联调/测试可指向其他目录） */
  contractsDir: string;
  /** 本地维护开关落盘文件（停机部署容器重启后仍保持维护态；默认 data/maintenance.json） */
  maintenanceStateFile?: string;
}

function env(name: string, fallback = ''): string {
  return process.env[name] ?? fallback;
}

export function loadConfig(): ScaffoldConfig {
  const port = Number(env('PORT', '3000'));
  return {
    host: env('HOST', '0.0.0.0'),
    port: Number.isFinite(port) ? port : 3000,
    hubBase: env('HUB_BASE').replace(/\/+$/, ''),
    systemId: env('HUB_SYSTEM_ID'),
    clientId: env('HUB_CLIENT_ID', env('HUB_SYSTEM_ID')),
    clientSecret: env('HUB_CLIENT_SECRET'),
    sessionCookie: env('APP_SESSION_COOKIE', 'app_sid'),
    maintenancePollMs: Number(env('APP_MAINTENANCE_POLL_MS', '15000')),
    dataFile: env('APP_DATA_FILE', path.join(projectRoot, 'data', 'store.json')),
    contractsDir: env('APP_CONTRACTS_DIR', path.join(projectRoot, 'contracts')),
    maintenanceStateFile: env('APP_MAINTENANCE_STATE_FILE', path.join(projectRoot, 'data', 'maintenance.json')),
  };
}

export function assertHubConfig(cfg: ScaffoldConfig): void {
  const missing: string[] = [];
  if (!cfg.hubBase) missing.push('HUB_BASE');
  if (!cfg.systemId) missing.push('HUB_SYSTEM_ID');
  if (!cfg.clientId) missing.push('HUB_CLIENT_ID');
  if (!cfg.clientSecret) missing.push('HUB_CLIENT_SECRET');
  if (missing.length > 0) {
    throw new Error(`缺少集成中心 .env 配置：${missing.join(', ')}（把开工包 B 块落盘为项目根 .env）`);
  }
}
