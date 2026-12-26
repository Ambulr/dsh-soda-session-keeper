// digest.js — 会话看护的「非主根会话摘要抓包」选配（2026-12-23，2.4.0；默认关）
// 抓包：session/event 上 cwd ≠ 主工作区的会话（QQ 公开/部分档、tieba、worktree 等），每轮 assistant 回答结束
//   （turn/end）把「本轮真实 user 文本 + assistant 最终可见文本」append 到 spool（~/.dsh/session-digest/spool/<sid>.jsonl）。
//   纯规则、零模型、不发任何 QQ / 外部消息、不碰 QQ 会话。
// 巡检：每天第一次见到 turn/start（任意会话）时看一眼 spool：某非主根会话距上次有效总结 ≥ afterHours 且
//   spool 有晚于上次总结的新回合 → 写进待摘要队列 ~/.dsh/session-digest/digest-queue.json（worker 再来消费）。
// 配置：config.digest = { enabled:false, afterHours:12, mainWorkspace:'D:\\work', spoolDir:'', queueFile:'' }
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

export const DIGEST_DEFAULTS = { enabled: false, afterHours: 12, mainWorkspace: '', spoolDir: '', queueFile: '', excludeCwds: [] };

export function normalizeDigest(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const n = Number(r.afterHours);
  return {
    enabled: r.enabled === true,
    afterHours: Number.isFinite(n) && n >= 1 ? n : 12,
    mainWorkspace: typeof r.mainWorkspace === 'string' ? r.mainWorkspace.trim() : '',
    spoolDir: typeof r.spoolDir === 'string' ? r.spoolDir.trim() : '',
    queueFile: typeof r.queueFile === 'string' ? r.queueFile.trim() : '',
    excludeCwds: Array.isArray(r.excludeCwds) ? r.excludeCwds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [],
  };
}

const NOISE_KIND = new Set(['runtime-context', 'latest-reminder', 'plugin:dsh-vision-router', 'ptc-mode', 'system-reminder']);
const NOISE_TEXT = /^\s*(【todo 检查】|【todo 收尾】|【会话看护】|【自动唤醒|<system-reminder>|<\/system-reminder>)/;

export function cleanUserText(t) {
  let x = String(t || '');
  x = x.replace(/\[DVR image-history format:[\s\S]*?(?=\n\n|$)/g, '').trim();
  return x.split('\n').filter((l) => !NOISE_TEXT.test(l)).join('\n').trim();
}
export function textOf(content) {
  return Array.isArray(content) ? content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim() : '';
}

/** 读 SUMMARY.md 的轻量版：校验 checksum，返回 { ok, kind:'handwritten'|'draft'|'placeholder'|'none', summarizedAtMs } */
export function readSummaryFile(dir) {
  try {
    const name = path.basename(dir);
    const t = fs.readFileSync(path.join(dir, 'SUMMARY.md'), 'utf8').replace(/\r\n/g, '\n');
    const tm = t.match(/^#\s+(.+)$/m), cm = t.match(/^checksum:\s*([0-9a-f]{8})$/m), hm = t.match(/^handwritten:\s*(yes|no)$/m), sm = t.match(/^autoSource:\s*(.+)$/m), at = t.match(/^summarizedAt:\s*(.+)$/m);
    if (!tm || !cm) return { ok: false, kind: 'none', summarizedAtMs: 0 };
    const expect = crypto.createHash('sha256').update(name + '|' + tm[1].trim()).digest('hex').slice(0, 8);
    if (cm[1] !== expect) return { ok: false, kind: 'none', summarizedAtMs: 0 };
    const auto = (hm ? hm[1] : '') === 'no';
    const body = (t.split(/^##\s*总结\s*$/m)[1] || '').trim();
    const atMs = at ? Date.parse(at[1].trim()) : 0;
    if (!auto) return { ok: true, kind: 'handwritten', summarizedAtMs: Number.isFinite(atMs) ? atMs : 0 };
    if (sm && body && !/自动补的命名/.test(body)) return { ok: true, kind: 'draft', summarizedAtMs: Number.isFinite(atMs) ? atMs : 0 };
    return { ok: false, kind: 'placeholder', summarizedAtMs: Number.isFinite(atMs) ? atMs : 0 };
  } catch { return { ok: false, kind: 'none', summarizedAtMs: 0 } }
}

function localDate(now) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now)); } catch { return new Date(now).toISOString().slice(0, 10) }
}

export class DigestWatcher {
  constructor(getCfg, opts = {}) {
    this.getCfg = getCfg;
    this.home = opts.home || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    this.sessionsRoot = opts.sessionsRoot || path.join(this.home, 'sessions');
    this.base = opts.base || path.join(this.home, 'session-digest');
    this.now = opts.now || (() => Date.now());
    this.buffers = new Map();
    this.lastError = null;
  }
  cfg() { try { return normalizeDigest(this.getCfg()?.digest); } catch { return normalizeDigest(null) } }
  spoolDir(c) { return c.spoolDir || path.join(this.base, 'spool') }
  queueFile(c) { return c.queueFile || path.join(this.base, 'digest-queue.json') }
  stateFile() { return path.join(this.base, 'keeper-digest-state.json') }

  /** 2026-12-26（2.5.1）：不抓摘要 worker 自己的会话 —— 它们替别人写 SUMMARY，再被抓包就会自激循环。
   *  来源：配置 digest.excludeCwds + 自动读 ~/.dsh/session-digest/config.json 里的 cwd（digest 插件给它建 worker 用的目录）。 */
  excludedCwds(c = this.cfg()) {
    const list = Array.isArray(c.excludeCwds) ? c.excludeCwds.slice() : [];
    try {
      const dc = JSON.parse(fs.readFileSync(path.join(this.base, 'config.json'), 'utf8'));
      if (typeof dc?.cwd === 'string' && dc.cwd.trim()) list.push(dc.cwd.trim());
    } catch {}
    const out = new Set();
    for (const p of list) { try { out.add(path.resolve(String(p)).toLowerCase()); } catch {} }
    return out;
  }

  isNonMain(session, c) {
    const cwd = session?.header?.cwd || session?.meta?.cwd || session?.cwd;
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    let cwdKey = '';
    try { cwdKey = path.resolve(cwd).toLowerCase(); } catch { return null; }
    if (c.mainWorkspace) { try { if (path.resolve(c.mainWorkspace).toLowerCase() === cwdKey) return null; } catch { return null } }
    if (this.excludedCwds(c).has(cwdKey)) return null;
    if ((session?.header?.delegationDepth ?? 0) > 0) return null;
    return cwd;
  }

  onEvent(session, event) {
    if (!event || !event.type) return;
    const c = this.cfg();
    if (!c.enabled) return;
    const sid = typeof session?.id === 'string' ? session.id : '';
    if (!sid) return;
    // 每天第一次见到 turn/start（任何会话，含主工作区）→ 巡检一次
    if (event.type === 'turn/start') { this.dailyCheck(c); }
    const cwd = this.isNonMain(session, c);
    if (!cwd) return;
    const d = event.data || {};
    if (event.type === 'user/message') {
      const kind = d.source?.kind || '';
      if (NOISE_KIND.has(kind)) return;
      const t = cleanUserText(textOf(d.content));
      if (!t) return;
      const b = this.buffers.get(sid) || { user: [], assistant: '', startedAt: this.now() };
      if (b.user.length < 6) b.user.push(t.slice(0, 800));
      this.buffers.set(sid, b);
      return;
    }
    if (event.type === 'assistant/message') {
      const t = textOf(d.message?.content);
      if (!t) return;
      const b = this.buffers.get(sid) || { user: [], assistant: '', startedAt: this.now() };
      b.assistant = t.slice(0, 1500);
      this.buffers.set(sid, b);
      return;
    }
    if (event.type === 'turn/end') {
      const b = this.buffers.get(sid);
      if (!b) return;
      this.buffers.delete(sid);
      if (!b.user.length && !b.assistant) return;
      try {
        const dir = this.spoolDir(c);
        fs.mkdirSync(dir, { recursive: true });
        const rec = { sessionId: sid, title: session?.header?.title || '', cwd, ts: this.now(), user: b.user, assistant: b.assistant };
        fs.appendFileSync(path.join(dir, sid + '.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
      } catch (e) { this.lastError = 'digest spool: ' + String(e?.message || e); }
    }
  }

  readState() { try { return JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')); } catch { return {} } }
  // 2026-12-26（2.5.2）：原子写（tmp + rename）—— 写一半被杀不会留坏 JSON 把 lastCheckDate 丢掉
  saveState(s) { try { fs.mkdirSync(this.base, { recursive: true }); const tmp = this.stateFile() + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify(s, null, 1), 'utf8'); fs.renameSync(tmp, this.stateFile()); } catch {} }

  findSessionDir(sid) {
    try {
      for (const ws of fs.readdirSync(this.sessionsRoot)) {
        const d = path.join(this.sessionsRoot, ws, sid);
        if (fs.existsSync(path.join(d, 'session.v4.jsonl.zstd'))) return d;
      }
    } catch {}
    return null;
  }

  dailyCheck(c = this.cfg()) {
    const now = this.now();
    const today = localDate(now);
    const st = this.readState();
    if (st.lastCheckDate === today) return null;
    st.lastCheckDate = today; this.saveState(st);
    return this.scanQueue(c, now);
  }

  /** 扫 spool：距上次有效总结 ≥ afterHours 且有晚于上次总结的新回合 → 入 digest-queue.json */
  scanQueue(c = this.cfg(), now = this.now()) {
    const dir = this.spoolDir(c);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { files = [] }
    let queue = { updatedAt: '', items: [] };
    try { queue = JSON.parse(fs.readFileSync(this.queueFile(c), 'utf8')); } catch {}
    const old = new Map((Array.isArray(queue.items) ? queue.items : []).map((x) => [x.sessionId, x]));
    const skipCwds = this.excludedCwds(c);
    let added = 0;
    for (const f of files) {
      const sid = f.replace(/\.jsonl$/, '');
      let recs = [];
      try { recs = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { continue }
      if (!recs.length) continue;
      // 2.5.1：残留的 worker spool 也不入队（按 spool 里记的 cwd 兜底）
      const recCwd = String(recs[recs.length - 1].cwd || '').trim();
      if (recCwd) { try { if (skipCwds.has(path.resolve(recCwd).toLowerCase())) continue; } catch {} }
      const latestTs = Math.max(...recs.map((r) => Number(r.ts) || 0));
      const firstTs = Math.min(...recs.map((r) => Number(r.ts) || 0));
      const sdir = this.findSessionDir(sid);
      const sum = sdir ? readSummaryFile(sdir) : { ok: false, kind: 'none', summarizedAtMs: 0 };
      // 2026-12-26（2.5.2，v2.0 全量自检 D1）：手写 SUMMARY 一律不自动重写。
      // 之前只比 latestTs 与 summarizedAt：营业 SOP 先写总结再收尾，收尾的 turn/end 比总结晚 4–15 秒，
      // 被误判成「总结之后又有新回合」→ worker 整份覆盖手写稿（12-24 实测 3 场被改成 handwritten:no）。
      if (sum.ok && sum.kind === 'handwritten') continue;
      const lastSum = sum.ok ? (sum.summarizedAtMs || 0) : 0;
      if (lastSum && latestTs <= lastSum) continue; // 没有比上次总结更新的回合
      const since = lastSum || firstTs;
      if (now - since < c.afterHours * 3600e3) continue;
      const prev = old.get(sid);
      if (prev && prev.latestTs === latestTs) continue; // 已经入过队
      queue.items = queue.items.filter((x) => x.sessionId !== sid);
      queue.items.push({ sessionId: sid, cwd: recs[recs.length - 1].cwd || '', latestTs, firstTs, lastSummaryAt: lastSum || null, summaryKind: sum.kind, queuedAt: new Date(now).toISOString(), reason: 'spool-newer-than-summary & >= afterHours' });
      added++;
    }
    queue.updatedAt = new Date(now).toISOString();
    if (added || queue.items.length) {
      try { fs.mkdirSync(this.base, { recursive: true }); const qf = this.queueFile(c); const tmp = qf + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify(queue, null, 1), 'utf8'); fs.renameSync(tmp, qf); } catch {}
    }
    return { added, pending: queue.items.length };
  }
}
