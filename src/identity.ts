// 身份链路三件（不计入三个必实接口，由第 5 步固定项「验身份全链路」运行时实证）：
//   ① 验票：#ticket= → （hub JWKS 离线验签，可选）→ POST /api/v1/tickets/redeem → 200 {sub,sys,appCount} 才建本地会话
//   ② 登录单拉：GET /accounts/{identityKey}/profile → 映射本地角色（覆盖式映射）
//   ③ 角色回传：POST /role-report 全量覆盖（登录/每日 02:00/本地角色变更即时）
// 纪律：本地只轻映射 identity_key ↔ 应用内角色；不建账号体系、不存密码。
import { randomUUID } from 'node:crypto';
import type { HubClientWrapper, ProfileView } from './hub.js';
import type { LocalUser, Store } from './store.js';

export type TicketFailReason = 'replayed' | 'expired' | 'bad_sig' | 'error' | 'no_ticket';

export interface TicketOutcome {
  ok: boolean;
  status: number;
  sub?: string;
  sys?: string;
  appCount?: number;
  showBackToHub?: boolean;
  reason?: TicketFailReason;
  bizCode?: string | null;
  message?: string;
  /** 页面提示文案键 → 统一文案（409/410/400 一律拒绝） */
  userMessage?: string;
}

/** 票据失败的用户文案（应用侧文案，可按自己风格改；语义固定） */
export const TICKET_MESSAGES: Record<TicketFailReason, string> = {
  replayed: '登录链接已使用，请从集成中心重新进入',
  expired: '登录链接已失效，请从集成中心重新进入',
  bad_sig: '登录链接无效，请从集成中心重新进入',
  error: '登录失败，请稍后重试或从集成中心重新进入',
  no_ticket: '缺少登录票据，请从集成中心进入',
};

/** 身份 → 应用内角色映射（映射规则由业务系统自定；这里给出推荐默认） */
export function mapProfileToRoles(p: ProfileView): string[] {
  if (p.globalRole === 'platform_admin_super') return ['应用管理员'];
  if (p.globalRole === 'platform_admin_onlyview') return ['只读'];
  if (p.standing.developer) return ['应用管理员'];
  if (p.standing.grant) return ['操作工'];
  return ['普通成员'];
}

/** 校验票据目标系统是否是本应用（防拿 A 应用的票进 B 应用） */
export function ticketBelongsToSystem(sys: string | undefined, systemId: string): boolean {
  return typeof sys === 'string' && sys === systemId;
}

export interface Session {
  id: string;
  identityKey: string;
  createdAt: number;
  /** appCount > 1 才显示「返回平台」；只有 1 个应用时返回平台无意义 */
  showBackToHub: boolean;
  roles: string[];
  displayName: string;
}
