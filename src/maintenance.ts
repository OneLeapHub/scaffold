// 维护信号（大版本停机部署接入契约）：
//   · 权威事实在集成中心：GET /api/v1/integrations/{systemId}/maintenance → {maintenance, maintenanceUntil}
//   · 应用侧只做两件事：① 定时/按请求读信号缓存下来 ② 提供一个本地开关给部署脚本「切维护态/切回」调用
//   · 本地开关 || 集成中心信号 任一为"维护中" → 后端写 API 拒写、前端全局拦截弹窗
//   · 不写死开关、不写死时间；maintenanceUntil 未到才算维护中（信号过期自动退出）
//   · 本地开关落盘（stateFile）：停机部署「停旧起新」容器重启后仍保持维护态，探测 ok 后由脚本切回
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { HubClientWrapper } from './hub.js';

export interface MaintenanceSnapshot {
  /** 集成中心信号 */
  hubMaintenance: boolean;
  hubMaintenanceUntil: string | null;
  /** 本地开关（部署脚本调用；落盘到 stateFile，容器重启不丢） */
  localMaintenance: boolean;
  /** 本地开关的预计恢复时刻（与 hub 信号分开存，互不覆盖） */
  localUntil: string | null;
  localReason: string | null;
  /** 最近一次成功读信号的时刻（毫秒） */
  fetchedAt: number;
  hubError: string | null;
}

export interface MaintenanceGateOptions {
  /** 本地开关落盘文件（默认由调用方传 data 目录下 maintenance.json；空 = 仅内存） */
  stateFile?: string | null;
}

export interface MaintenanceGate {
  snapshot(): MaintenanceSnapshot;
  /** 当前是否处于维护窗口（本地开关 或 集成中心信号且 maintenanceUntil 未到） */
  isMaintenance(): boolean;
  /** 实际生效的预计恢复时刻（ISO 或 null）：前端弹窗按它算"约 X 秒" */
  effectiveUntil(): string | null;
  /** 从集成中心刷新一次信号（失败时保留上一次结果并记录错误） */
  refresh(): Promise<MaintenanceSnapshot>;
  /** 部署脚本开关：on=true 切维护态（停容器前第一步），on=false 切回（探测/回调完成后最后一步） */
  setLocal(on: boolean, opts?: { until?: string | null; reason?: string | null }): MaintenanceSnapshot;
}

function untilActive(until: string | null, now: number): boolean {
  if (!until) return true;
  const t = new Date(until).getTime();
  return Number.isFinite(t) ? t > now : true;
}

export function createMaintenanceGate(hub: HubClientWrapper, opts: MaintenanceGateOptions = {}): MaintenanceGate {
  const stateFile = opts.stateFile || null;
  const state: MaintenanceSnapshot = {
    hubMaintenance: false,
    hubMaintenanceUntil: null,
    localMaintenance: false,
    localUntil: null,
    localReason: null,
    fetchedAt: 0,
    hubError: null,
  };

  // 启动恢复本地维护态：停机部署「停旧起新」期间容器重启，必须仍然拒写并弹维护页
  if (stateFile && existsSync(stateFile)) {
    try {
      const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as {
        localMaintenance?: boolean;
        localUntil?: string | null;
        localReason?: string | null;
      };
      if (raw.localMaintenance === true) {
        state.localMaintenance = true;
        state.localUntil = typeof raw.localUntil === 'string' ? raw.localUntil : null;
        state.localReason = typeof raw.localReason === 'string' ? raw.localReason : null;
      }
    } catch {
      // 文件损坏按未维护处理
    }
  }

  function persist(): void {
    if (!stateFile) return;
    try {
      if (!state.localMaintenance) {
        rmSync(stateFile, { force: true });
        return;
      }
      mkdirSync(path.dirname(stateFile), { recursive: true });
      writeFileSync(
        stateFile,
        JSON.stringify(
          { localMaintenance: true, localUntil: state.localUntil, localReason: state.localReason },
          null,
          2,
        ),
      );
    } catch {
      // 落盘失败不影响进程内维护态生效
    }
  }

  function hubActive(now = Date.now()): boolean {
    if (!state.hubMaintenance) return false;
    return untilActive(state.hubMaintenanceUntil, now);
  }

  function localActive(now = Date.now()): boolean {
    if (!state.localMaintenance) return false;
    return untilActive(state.localUntil, now);
  }

  return {
    snapshot: () => ({ ...state }),
    isMaintenance: () => localActive() || hubActive(),
    effectiveUntil: () => {
      const now = Date.now();
      if (localActive(now)) return state.localUntil ?? null;
      if (hubActive(now)) return state.hubMaintenanceUntil ?? null;
      return state.localUntil ?? state.hubMaintenanceUntil ?? null;
    },
    async refresh() {
      const r = await hub.getMaintenance();
      state.fetchedAt = Date.now();
      if (r.ok && r.data && typeof r.data === 'object') {
        const d = r.data as { maintenance?: boolean; maintenanceUntil?: string | null };
        state.hubMaintenance = d.maintenance === true;
        state.hubMaintenanceUntil = typeof d.maintenanceUntil === 'string' ? d.maintenanceUntil : null;
        state.hubError = null;
      } else {
        // 读不到维护信号：不擅自进入维护态（避免 hub 抖动导致全站拒写），仅记录错误供排查
        state.hubError = r.bizCode ? `${r.bizCode} ${r.message}` : r.message || `HTTP ${r.status}`;
      }
      return { ...state };
    },
    setLocal(on, opts) {
      state.localMaintenance = on;
      state.localReason = on ? opts?.reason ?? null : null;
      state.localUntil = on ? opts?.until ?? null : null;
      persist();
      return { ...state };
    },
  };
}

/** 计算「约 X 秒」：用 maintenanceUntil 与当前时间之差，不写死 */
export function approxSecondsUntil(untilIso: string | null, now = Date.now()): number {
  if (!untilIso) return 0;
  const t = new Date(untilIso).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.round((t - now) / 1000));
}
