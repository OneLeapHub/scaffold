// own 实体注册表：从只读契约包（contracts/）读取本系统名下的实体与资源段。
// 装包即锚定：实体授权面由需求审批通过后写入契约 ownership.json / resources.json，
// 这里不手填实体名、不改契约——换契约版本后自动跟着变。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface OwnEntity {
  entity: string;
  seg: string;
  resourceCode: string;
  meaning?: string;
}

interface OwnershipFile {
  entities?: Array<{ name: string; meaning?: string; owner?: { kind?: string; code?: string } }>;
}
interface ResourceFileEntry {
  code: string;
  entity: string;
  accessMode?: string;
  ownerKind?: string;
  owner?: string;
  upstream?: { kind?: string; path?: string };
}

export function loadOwnEntities(contractsDir: string, systemId: string): OwnEntity[] {
  const ownershipPath = path.join(contractsDir, 'ownership.json');
  const resourcesPath = path.join(contractsDir, 'resources.json');
  if (!existsSync(ownershipPath) || !existsSync(resourcesPath)) return [];
  const ownership = JSON.parse(readFileSync(ownershipPath, 'utf8')) as OwnershipFile;
  const resources = JSON.parse(readFileSync(resourcesPath, 'utf8')) as ResourceFileEntry[];
  const out: OwnEntity[] = [];
  for (const e of ownership.entities ?? []) {
    if (e.owner?.kind !== 'app' || e.owner?.code !== systemId) continue;
    const res = resources.find((r) => r.ownerKind === 'app' && r.owner === systemId && r.entity === e.name);
    if (!res) continue;
    const seg = res.code.startsWith(`${systemId}.`) ? res.code.slice(systemId.length + 1) : res.code;
    out.push({ entity: e.name, seg, resourceCode: res.code, meaning: e.meaning });
  }
  return out;
}
