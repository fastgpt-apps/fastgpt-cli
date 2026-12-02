/**
 * 强制停止层（Blocker）：记录「死路」状态，防止 Agent 换命令/改参数空转。
 * 按账号隔离存放在 <accountHome>/blocked.json，24 小时自动过期。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureAccountHome } from './account.ts';

export interface BlockRecord {
  code: string;
  message: string;
  hint?: string;
  forbidden?: string;
  mustEndTurn?: boolean;
  resolvedBy?: string;
  blockedAt: string;
}

const TTL_MS = 24 * 3600 * 1000;

export class BlockerStore {
  private readonly file: string;

  constructor(private readonly accountHome: string) {
    this.file = path.join(accountHome, 'blocked.json');
  }

  get(): BlockRecord | null {
    try {
      const b = JSON.parse(fs.readFileSync(this.file, 'utf8')) as BlockRecord;
      if (Date.now() - new Date(b.blockedAt).getTime() > TTL_MS) {
        this.clear();
        return null;
      }
      return b;
    } catch {
      return null;
    }
  }

  set(record: Omit<BlockRecord, 'blockedAt'>): void {
    ensureAccountHome(this.accountHome);
    const full: BlockRecord = { ...record, blockedAt: new Date().toISOString() };
    fs.writeFileSync(this.file, JSON.stringify(full, null, 2), { mode: 0o600 });
  }

  clear(): void {
    try {
      fs.unlinkSync(this.file);
    } catch {
      /* ignore */
    }
  }

  toEnvelope(b: BlockRecord): Record<string, unknown> {
    return {
      ok: false,
      blocked: true,
      error: {
        type: 'platform',
        subtype: b.code,
        message: b.message,
        hint: b.hint,
        action_required: 'user',
        dead_end: true,
        must_end_turn: b.mustEndTurn !== false,
        forbidden: b.forbidden,
        resolved_by: b.resolvedBy,
        blocked_at: b.blockedAt,
        note: '当前账号已进入阻断状态，换命令或改参数均不会产生不同结果',
      },
    };
  }
}
