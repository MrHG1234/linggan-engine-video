// SQLite（node:sqlite，WAL）。所有 JSON 列以 TEXT 存储，读写由 DAO 负责序列化。
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const SCHEMA = [
  // v1
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, email TEXT UNIQUE, phone TEXT UNIQUE, name TEXT, password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'merchant', credits REAL NOT NULL DEFAULT 0, industry TEXT, settings TEXT,
    created_at INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'web',
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen INTEGER);
  CREATE TABLE IF NOT EXISTS credit_ledger (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, delta REAL NOT NULL, balance REAL NOT NULL,
    reason TEXT, ref TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS cost_ledger (id TEXT PRIMARY KEY, account_id TEXT, project_id TEXT, job_id TEXT, provider TEXT, model TEXT,
    kind TEXT, usage TEXT, cost_yuan REAL NOT NULL DEFAULT 0, credits REAL NOT NULL DEFAULT 0, note TEXT, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_cost_project ON cost_ledger(project_id);
  CREATE INDEX IF NOT EXISTS idx_cost_created ON cost_ledger(created_at);
  CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT NOT NULL, name TEXT, os TEXT, version TEXT,
    status TEXT, platforms TEXT, last_seen INTEGER, created_at INTEGER NOT NULL, UNIQUE(account_id, device_id));
  CREATE TABLE IF NOT EXISTS agent_commands (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, agent_id TEXT, type TEXT NOT NULL, payload TEXT,
    status TEXT NOT NULL DEFAULT 'pending', result TEXT, error TEXT, progress TEXT, idempotency_key TEXT UNIQUE, job_id TEXT,
    created_at INTEGER NOT NULL, delivered_at INTEGER, finished_at INTEGER, deadline INTEGER);
  CREATE INDEX IF NOT EXISTS idx_cmd_pending ON agent_commands(account_id, status);
  CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT, industry TEXT, goal TEXT, brief TEXT,
    platform TEXT NOT NULL DEFAULT 'douyin', stage TEXT NOT NULL DEFAULT 'keywords', status TEXT NOT NULL DEFAULT 'active',
    keywords TEXT, keyword_routes TEXT, selected_benchmark_id TEXT, storyboard TEXT, product TEXT, person TEXT, lookbook TEXT,
    settings TEXT, auto_mode INTEGER NOT NULL DEFAULT 0, find_feedback TEXT, cover TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_projects_account ON projects(account_id);
  CREATE TABLE IF NOT EXISTS benchmarks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, account_id TEXT NOT NULL, platform TEXT NOT NULL,
    item_id TEXT NOT NULL, item TEXT NOT NULL, rank INTEGER, reason TEXT, scores TEXT, analysis TEXT, status TEXT NOT NULL DEFAULT 'candidate',
    created_at INTEGER NOT NULL, UNIQUE(project_id, platform, item_id));
  CREATE TABLE IF NOT EXISTS benchmark_memory (account_id TEXT NOT NULL, platform TEXT NOT NULL, item_id TEXT NOT NULL, kind TEXT NOT NULL,
    title TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(account_id, platform, item_id, kind));
  CREATE TABLE IF NOT EXISTS keyword_memory (account_id TEXT NOT NULL, keyword TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(account_id, keyword));
  CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT, storage_key TEXT NOT NULL,
    mime TEXT, width INTEGER, height INTEGER, meta TEXT, created_at INTEGER NOT NULL, deleted_at INTEGER);
  CREATE TABLE IF NOT EXISTS portraits (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT, status TEXT NOT NULL,
    asset_ids TEXT, consent_id TEXT, group_id TEXT, remote_asset_ids TEXT, liveness_url TEXT, liveness_session TEXT, description TEXT,
    error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS consents (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, kind TEXT NOT NULL, version TEXT NOT NULL, text TEXT,
    signer_name TEXT, ip TEXT, user_agent TEXT, ref TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS segments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, idx INTEGER NOT NULL, start REAL, end REAL, duration REAL,
    shot_indexes TEXT, clip_key TEXT, masked_keys TEXT, has_face INTEGER, contract TEXT, status TEXT NOT NULL DEFAULT 'pending',
    chosen_candidate_id TEXT, extra_prompt TEXT, error TEXT, updated_at INTEGER, UNIQUE(project_id, idx));
  CREATE TABLE IF NOT EXISTS candidates (id TEXT PRIMARY KEY, segment_id TEXT NOT NULL, project_id TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 0,
    slot INTEGER NOT NULL DEFAULT 0, provider TEXT, remote_task_id TEXT, status TEXT NOT NULL DEFAULT 'queued', mask TEXT, video_key TEXT,
    last_frame_key TEXT, thumb_key TEXT, qc TEXT, score REAL, cost_yuan REAL, request TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_cand_seg ON candidates(segment_id);
  CREATE TABLE IF NOT EXISTS scripts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version INTEGER NOT NULL, lines TEXT NOT NULL, title TEXT,
    hashtags TEXT, fogg TEXT, checks TEXT, voice TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS renders (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
    video_key TEXT, srt_key TEXT, script_key TEXT, cover_key TEXT, duration REAL, aigc TEXT, options TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT, kind TEXT, title TEXT, body TEXT,
    read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, account_id TEXT, project_id TEXT, parent_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 0, payload TEXT, result TEXT, error TEXT, error_code TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, run_after INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT, lease_until INTEGER, idempotency_key TEXT UNIQUE, progress REAL NOT NULL DEFAULT 0, progress_text TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0, wait_reason TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(status, run_after, priority);
  CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs(project_id);
  CREATE INDEX IF NOT EXISTS idx_jobs_parent ON jobs(parent_id);
  CREATE TABLE IF NOT EXISTS job_steps (job_id TEXT NOT NULL, step_key TEXT NOT NULL, status TEXT NOT NULL, output TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(job_id, step_key));
  CREATE TABLE IF NOT EXISTS job_events (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, project_id TEXT, account_id TEXT,
    level TEXT NOT NULL, message TEXT NOT NULL, data TEXT, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id);
  CREATE INDEX IF NOT EXISTS idx_events_project ON job_events(project_id, id);`,
  // v2（老板决策 2026-11-29）：积分按成本×倍率、失败退还；分段小样 → 确认 → 高清；对口型；替换评分
  `ALTER TABLE cost_ledger ADD COLUMN refunded_yuan REAL NOT NULL DEFAULT 0;
  ALTER TABLE cost_ledger ADD COLUMN refunded_credits REAL NOT NULL DEFAULT 0;
  ALTER TABLE cost_ledger ADD COLUMN label TEXT;
  ALTER TABLE credit_ledger ADD COLUMN project_id TEXT;
  ALTER TABLE credit_ledger ADD COLUMN kind TEXT;
  CREATE INDEX IF NOT EXISTS idx_credit_project ON credit_ledger(project_id);
  ALTER TABLE segments ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE segments ADD COLUMN final_candidate_id TEXT;
  ALTER TABLE segments ADD COLUMN final_status TEXT;
  ALTER TABLE candidates ADD COLUMN quality TEXT NOT NULL DEFAULT 'preview';
  ALTER TABLE candidates ADD COLUMN cost_id TEXT;
  ALTER TABLE candidates ADD COLUMN lipsync_key TEXT;
  ALTER TABLE candidates ADD COLUMN preview_key TEXT;
  ALTER TABLE candidates ADD COLUMN voice_hash TEXT;
  ALTER TABLE candidates ADD COLUMN source_candidate_id TEXT;`,
  // v3（补充说明 2：一键做爆款改版）：作品状态、@提及、批量、我的产品、人物的自拍视频与声音、存储期限、本地保存、文字契约
  `CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, selling_point TEXT, immutable TEXT,
    asset_ids TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_products_account ON products(account_id);
  ALTER TABLE portraits ADD COLUMN video_asset_id TEXT;
  ALTER TABLE portraits ADD COLUMN voice_asset_id TEXT;
  ALTER TABLE portraits ADD COLUMN voice_id TEXT;
  ALTER TABLE portraits ADD COLUMN voice_status TEXT;
  ALTER TABLE projects ADD COLUMN state TEXT;
  ALTER TABLE projects ADD COLUMN mentions TEXT;
  ALTER TABLE projects ADD COLUMN batch_id TEXT;
  ALTER TABLE projects ADD COLUMN started_at INTEGER;
  ALTER TABLE projects ADD COLUMN finished_at INTEGER;
  ALTER TABLE projects ADD COLUMN expires_at INTEGER;
  ALTER TABLE projects ADD COLUMN reminded_at INTEGER;
  ALTER TABLE segments ADD COLUMN redo INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE segments ADD COLUMN text_contract TEXT;
  ALTER TABLE renders ADD COLUMN local_path TEXT;`,
  // v4（2026-12-09 拍板）：充值意向（不接在线支付，只记录 + 通知运营）；顾问信息按账号填
  `CREATE TABLE IF NOT EXISTS recharge_intents (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, yuan REAL NOT NULL, credits INTEGER NOT NULL,
    tier TEXT, status TEXT NOT NULL DEFAULT 'open', note TEXT, created_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_recharge_account ON recharge_intents(account_id, created_at);`,
  // v5（2026-12-09 拍板 决定 3）：@文案 用的口播文案库；@场景 用 assets(kind='scene')
  `CREATE TABLE IF NOT EXISTS script_lib (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL,
    created_at INTEGER NOT NULL, deleted_at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_scriptlib_account ON script_lib(account_id, created_at);`,
  // v6（2026-12-10 终验第二轮）：产品引导页补充的质感/卖点/固定点
  `ALTER TABLE products ADD COLUMN texture TEXT;
  ALTER TABLE products ADD COLUMN filled_at INTEGER;`,
  // v7（2026-12-15 拍板）：分段改由 AI 先看懂全片再定边界，每段带结构角色（钩子/痛点/展示…）和作用
  `ALTER TABLE segments ADD COLUMN part TEXT;
  ALTER TABLE segments ADD COLUMN purpose TEXT;`,
  // v8（2026-12-17）：变装视频——原片换了几套衣服、客户给每套指定的产品（look_map）、每段对应哪几套（look_spans）
  `ALTER TABLE projects ADD COLUMN look_map TEXT;
  ALTER TABLE segments ADD COLUMN look_spans TEXT;`,
  // v9（2026-12-17）：口播长度适配——片尾续拍的段（kind='tail'，没有原片片段，从上一段尾帧续拍）
  `ALTER TABLE segments ADD COLUMN kind TEXT NOT NULL DEFAULT 'copy';`,
  // v10（2026-12-18）：卡点变装每套只有 0.5 秒左右，短于生成下限的段从原片多取一截当参考（参考窗口 ref_start~ref_end），生成后只留这一段自己的时间
  `ALTER TABLE segments ADD COLUMN ref_start REAL;
  ALTER TABLE segments ADD COLUMN ref_end REAL;`,
  // v11（2026-12-18）：卡点变装整条一次生成——造型方案（近似背景、开头新动作、每套发型妆容发饰鞋子、定妆照）
  `ALTER TABLE projects ADD COLUMN styling TEXT;`,
];

export function openDb(dataDir, { filename = 'app.db' } = {}) {
  const path = filename === ':memory:' ? ':memory:' : resolve(dataDir, filename);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
  const cur = Number(db.prepare("SELECT v FROM meta WHERE k='schema_version'").get()?.v || 0);
  for (let v = cur; v < SCHEMA.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(SCHEMA[v]);
      db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('schema_version',?)").run(String(v + 1));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return wrap(db);
}

function wrap(db) {
  const cache = new Map();
  const stmt = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
  let depth = 0;
  return {
    raw: db,
    get: (sql, ...p) => stmt(sql).get(...p.map(bind)),
    all: (sql, ...p) => stmt(sql).all(...p.map(bind)),
    run: (sql, ...p) => stmt(sql).run(...p.map(bind)),
    exec: (sql) => db.exec(sql),
    /** 同步事务（可嵌套，内层用 SAVEPOINT） */
    tx(fn) {
      const sp = `sp${depth}`;
      if (depth === 0) db.exec('BEGIN IMMEDIATE'); else db.exec(`SAVEPOINT ${sp}`);
      depth++;
      try {
        const r = fn();
        depth--;
        if (depth === 0) db.exec('COMMIT'); else db.exec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        depth--;
        if (depth === 0) db.exec('ROLLBACK'); else db.exec(`ROLLBACK TO ${sp}`);
        throw e;
      }
    },
    close: () => db.close(),
  };
}

function bind(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

export const id = (prefix = '') => (prefix ? `${prefix}_` : '') + randomUUID().replace(/-/g, '').slice(0, 20);
export const now = () => Date.now();
export function j(v, d = null) {
  if (v === null || v === undefined || v === '') return d;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return d; }
}
