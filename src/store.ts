// 脚手架最小持久化：把 own 实体记录与"身份 → 应用内角色"轻映射存成 JSON 文件。
// 正式业务系统请替换为你的业务数据库：
//   - own 实体表：按契约 ownership.json 里本系统名下的实体建表，主键 id，另记 created_at / updated_at；
//   - 账号角色映射表：identity_key 为主键（不要另起用户名/工号），只存"应用内角色"轻映射。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface OwnRecord {
  id: string;
  entity: string;
  /** 业务写入的任意字段（脚手架原样落库，方便直接接探针 __probe_ 写入） */
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** 单调递增序号：游标增量按它排序/推进 */
  seq: number;
}

export interface LocalUser {
  identityKey: string;
  displayName: string;
  globalRole: string;
  standing: { developer: boolean; grant: boolean };
  status: 'active' | 'disabled' | 'left';
  feishu?: { dept?: string; title?: string };
  /** 映射到应用内的角色（如 管理员/主管/操作工/只读） */
  roles: string[];
  frozen: boolean;
  updatedAt: string;
}

export interface StoreData {
  records: OwnRecord[];
  users: LocalUser[];
  seq: number;
}

function emptyData(): StoreData {
  return { records: [], users: [], seq: 0 };
}

export class Store {
  private data: StoreData;
  constructor(private readonly file: string) {
    this.data = this.load();
  }

  private load(): StoreData {
    try {
      if (existsSync(this.file)) {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<StoreData>;
        return {
          records: Array.isArray(raw.records) ? raw.records : [],
          users: Array.isArray(raw.users) ? raw.users : [],
          seq: typeof raw.seq === 'number' ? raw.seq : 0,
        };
      }
    } catch {
      // 文件损坏按空库处理（正式实现请用数据库事务）
    }
    return emptyData();
  }

  private persist(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  // ── own 实体记录 ──
  insert(entity: string, payload: Record<string, unknown>): OwnRecord {
    this.data.seq += 1;
    const now = new Date().toISOString();
    const rec: OwnRecord = {
      id: `rec-${this.data.seq}`,
      entity,
      payload,
      createdAt: now,
      updatedAt: now,
      seq: this.data.seq,
    };
    this.data.records.push(rec);
    this.persist();
    return rec;
  }

  list(entity: string): OwnRecord[] {
    return this.data.records.filter((r) => r.entity === entity);
  }

  // ── 身份 → 应用内角色轻映射 ──
  getUser(identityKey: string): LocalUser | undefined {
    return this.data.users.find((u) => u.identityKey === identityKey);
  }

  upsertUser(u: LocalUser): void {
    const i = this.data.users.findIndex((x) => x.identityKey === u.identityKey);
    if (i >= 0) this.data.users[i] = u;
    else this.data.users.push(u);
    this.persist();
  }

  removeUser(identityKey: string): void {
    this.data.users = this.data.users.filter((u) => u.identityKey !== identityKey);
    this.persist();
  }

  allUsers(): LocalUser[] {
    return [...this.data.users];
  }

  /** 全量覆盖式映射：按最新 profile-batch 重写本地角色表（不在清单里的账号冻结并清空权限） */
  replaceUsers(next: LocalUser[]): void {
    const old = new Map(this.data.users.map((u) => [u.identityKey, u]));
    this.data.users = next.map((u) => ({
      ...u,
      // 停用/离职：冻结本地会话、清空角色（固定项⑤停用回归）
      frozen: u.status !== 'active',
      roles: u.status === 'active' ? u.roles : [],
    }));
    // 清单里不再出现的账号：视为已失去本应用关系，冻结并清角色
    for (const [key, prev] of old) {
      if (!next.some((u) => u.identityKey === key)) {
        this.data.users.push({ ...prev, frozen: true, roles: [], status: prev.status === 'active' ? 'disabled' : prev.status });
      }
    }
    this.persist();
  }
}
