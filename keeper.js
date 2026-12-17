/**
 * 看护半：管「不会自己收尾」的会话。
 *
 * QQ 这类渠道里一场会话能连聊几天，没人说晚安，手写总结的机会永远不会来。
 * 这里做三件事：
 *
 *   A. 会话「从空闲转为干活」的那一刻，扫一遍记忆文件（`记忆/` + `AGENTS.md`），
 *      跟上次记下的快照比：变了就提醒，点名具体哪几份文件改过。
 *   B. 首次见到这场会话时，只做一张「开场自查卡」：体检超时 / 市场关注超时，
 *      都新鲜就闭嘴 —— 不报「有 N 个文件」这种没信息量的话。
 *   C. 会话有对话、且距上次总结超过阈值时，催一句「该总结了」。
 *
 * 提醒不直接 followup 成用户消息（那样模型要等这一轮跑完才看到），
 * 先存 pending，挂到 `tools/post-execute` 的 additionalContexts 里，和 todo-nag
 * 同一套官方机制；兜底两条：一轮结束（running → idle）立即发；一直 running
 * 但没工具调用时，pendingTtlSec 到了才 followup。
 *
 * 为什么用轮询：要判的都是时间维度 —— 安静了多久、距上次总结多久。
 * 轮询只读 agent.status 和 session.log，事件载荷随版本变，升级就踩空。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { isSubagent } from './proactive.js';

const STATE_FILE_NAME = 'dsh-session-keeper-state.json';
const NOTICE_LOG_NAME = 'dsh-session-keeper-notices.jsonl';
const NOTICE_LOG_MAX = 2 * 1024 * 1024;

/** 提醒日志：一行一条 JSONL，攒基数用。路径跟状态文件同一个 .dsh。 */
function noticeLogFile() {
  const override = process.env.DSH_SESSION_KEEPER_LOG;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), NOTICE_LOG_NAME);
}

function stateFile() {
  // 显式覆盖给自测用，别让测试写真实的家目录
  const override = process.env.DSH_SESSION_KEEPER_STATE;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), STATE_FILE_NAME);
}

const MEMORY_EXT = new Set(['.md', '.json', '.txt']);

export class Keeper {
  constructor(ctx, cfg) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.state = readState();
    /** agentId -> 上一轮是不是在干活 */
    this.wasRunning = new Map();
    /** sessionId -> 本会话最近一次处于 running 的时间（用来识别「自己刚改的」） */
    this.lastRunningAt = new Map();
    /** sessionId -> Map(相对路径 -> { mtime, size, at })：本会话自己写过的文件（写账） */
    this.writeLog = new Map();
    /** agentId -> { text, at } —— 等下一次工具结果附带的提醒 */
    this.pending = new Map();
    this.lastError = null;
  }

  setConfig(cfg) {
    this.cfg = cfg;
  }

  /* ---------------- 写账：本会话自己写过哪些文件 ---------------- */

  /**
   * 工具写完文件后调一次（write / edit / apply_patch）。
   * 记下「写完那一瞬间的样子」。收工时用它区分「自己写的」和「别处改的」——
   * 写账有、而且文件之后没再被动过，才算自己写的。
   */
  recordWrite(agent, paths, now) {
    const sid = sessionIdOf(agent);
    if (!sid || !Array.isArray(paths) || paths.length === 0) return;
    const cwd = cwdOf(agent);
    let log = this.writeLog.get(sid);
    if (!log) {
      log = new Map();
      this.writeLog.set(sid, log);
    }
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const abs = absOf(raw.trim(), cwd);
      const rel = relOf(abs, cwd);
      const st = statOf(abs);
      if (st) log.set(rel, { mtime: Math.round(st.mtimeMs), size: st.size, at: now });
      else log.delete(rel);
    }
  }

  /* ---------------- 收工快照 ---------------- */

  /**
   * 一轮结束（running → idle）时拍快照：
   *   - 跟上次基线比，变了的文件如果在写账里、且写完之后没再被改 → 自己写的，吸收；
   *   - 否则算「别处改的」→ 记进 pendingExternal，等下一次开工再报（不打扰收工）。
   * 快照同时存每个文件的 size + hash，供下一轮开工「重读确认」用。
   */
  closeTurn(agent, now) {
    const sid = sessionIdOf(agent);
    if (!sid) return;
    const cwd = cwdOf(agent);
    const roots = this.cfg.memoryPaths.length ? this.cfg.memoryPaths : defaultMemoryPaths(cwd);
    const snapshot = scanMemory(roots, cwd);
    // 2026-12-17：根目录还在但文件全被删了 → 照样走 changed 报 removed（原来 count===0 直接 return）
    if (!snapshot.count && !rootsExist(roots, cwd)) return;

    const rec = this.record(sid);
    const prev = rec.memoryFiles || {};
    const changed = changedFiles(prev, snapshot.files);

    const writeLog = this.writeLog.get(sid) || new Map();
    const external = [];
    for (const item of changed) {
      const w = writeLog.get(item.rel);
      const st = statOf(absOf(item.rel, cwd));
      if (w && st && w.mtime === Math.round(st.mtimeMs) && w.size === st.size) continue;
      external.push(item);
    }

    rec.memoryStamp = snapshot.stamp;
    rec.memoryFiles = snapshot.files;
    rec.lastTurnEnd = { at: now, files: snapshotHashes(snapshot, cwd) };
    if (external.length) {
      rec.pendingExternal = mergeExternal(rec.pendingExternal, external);
    }
    saveState(this.state);
  }

  reset() {
    this.wasRunning.clear();
    this.lastRunningAt.clear();
    this.writeLog.clear();
    this.pending.clear();
    this.lastError = null;
  }

  /**
   * 每个 tick 调一次。`notify` 关掉时只清 pending，不扫描、不提醒。
   * 状态转移：idle→running 查记忆 + 判总结；running→idle 立即 flush。
   */
  track(agents, now) {
    if (!this.cfg.notify) {
      this.pending.clear();
      this.wasRunning.clear();
      this.lastRunningAt.clear();
      this.writeLog.clear();
      return;
    }
    this.flushPending(now, agents);
    for (const agent of agents) {
      const id = agentIdOf(agent);
      if (!id) continue;
      const running = agent.status !== 'idle';
      const was = this.wasRunning.get(id) ?? false;
      this.wasRunning.set(id, running);

      // 先判记忆（用「上一次 running」的时间做基准），再刷新 lastRunningAt。
      // 顺序反了会把本次 now 写进去，让「空闲期间的变化」被误判成「自己刚改的」。
      if (running && !was) {
        this.checkMemory(agent, now);
        this.maybeSummary(agent, now);
      }
      if (running) this.lastRunningAt.set(sessionIdOf(agent) || id, now);
      if (!running && was) {
        this.closeTurn(agent, now);
        this.flushOne(agent);
      }
    }
  }

  /* ---------------- 提醒排队 ---------------- */

  queue(agent, text) {
    const id = agentIdOf(agent);
    if (!id || !text) return;
    const cur = this.pending.get(id);
    // 2026-12-17 修（H6）：同一会话已有待投递提醒时合并而不是覆盖 ——
    // 同一 tick 里 checkMemory 和 maybeSummary 各排一条，原来只留最后一条，前一条永久丢。
    if (cur) this.pending.set(id, { text: cur.text + '\n\n' + text, at: cur.at });
    else this.pending.set(id, { text, at: Date.now() });
  }

  hasPending(sessionId) {
    return Boolean(sessionId) && this.pending.has(sessionId);
  }

  /** 会话栏「未读提醒」点直接读这个。 */
  pendingSnapshot() {
    const out = {};
    for (const id of this.pending.keys()) out[id] = true;
    return out;
  }

  takePending(agent) {
    const id = agentIdOf(agent);
    if (!id) return null;
    const item = this.pending.get(id);
    if (!item) return null;
    this.pending.delete(id);
    return createUserMessage(item.text);
  }

  flushOne(agent) {
    const id = agentIdOf(agent);
    if (!id) return;
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    this.deliver(agent, item.text);
  }

  flushPending(now, agents) {
    for (const [id, item] of this.pending) {
      if (now - item.at < this.cfg.pendingTtlSec * 1000) continue;
      this.pending.delete(id);
      const agent = agents.find((a) => agentIdOf(a) === id);
      if (agent) this.deliver(agent, item.text);
    }
  }

  /* ---------------- A. 记忆监护 ---------------- */

  checkMemory(agent, now, deliver = 'queue') {
    const sid = sessionIdOf(agent);
    if (!sid) return;
    const cwd = cwdOf(agent);
    const roots = this.cfg.memoryPaths.length ? this.cfg.memoryPaths : defaultMemoryPaths(cwd);
    const snapshot = scanMemory(roots, cwd);
    if (!snapshot.count && !rootsExist(roots, cwd)) return;

    const rec = this.record(sid);
    // 有基线才算「老会话」；旧状态里只有 memoryStamp 没有 files 的，补一次基线、不误报全量
    const first = !rec.memoryStamp || !rec.memoryFiles;
    const changed = !first && rec.memoryStamp !== snapshot.stamp;
    const send = (text, meta) => {
      if (!text) return;
      this.logNotice({
        sessionId: sid,
        kind: (meta && meta.kind) || 'memory',
        source: (meta && meta.source) || 'changed',
        deliver: deliver === 'inject' ? 'inject' : 'queue',
        files: (meta && meta.files) || [],
      });
      if (deliver === 'inject') this.injectNow(agent, text);
      else this.queue(agent, text);
    };

    if (first) {
      rec.memoryStamp = snapshot.stamp;
      rec.memoryFiles = snapshot.files;
      rec.lastMemoryAt = now;
      saveState(this.state);
      // 首次开工：不报文件数，报「开场自查卡」——体检 / 市场关注，都新鲜就闭嘴
      const card = this.bootCard(cwd, now);
      if (card) send(card, { kind: 'boot', source: 'boot' });
      return;
    }

    if (!changed) {
      // 没有新变化，但上一次收工可能攒了「别处改的」还没报
      if (Array.isArray(rec.pendingExternal) && rec.pendingExternal.length) {
        const report = mergeExternal([], rec.pendingExternal);
        rec.pendingExternal = [];
        saveState(this.state);
        send(this.memoryNotice(report, snapshot), {
          kind: 'memory',
          source: 'pendingExternal',
          files: report.map((item) => item.rel),
        });
      }
      return;
    }

    // 2026-12-13 完整版：收工快照 + 写账 + 重读兜底。
    // ① 上一次收工时记下的「别处改的」先并进来；
    // ② 收工之后（空闲期间）的变化：写账命中 → 自己写的；否则用收工快照的
    //    hash 重读确认——内容没变（只是时间戳动了）→ 跳过；内容真变了 → 报。
    const latest = changedFiles(rec.memoryFiles, snapshot.files);
    const writeLog = this.writeLog.get(sid) || new Map();
    const report = [];
    for (const item of Array.isArray(rec.pendingExternal) ? rec.pendingExternal : []) report.push(item);
    for (const item of latest) {
      const w = writeLog.get(item.rel);
      const st = statOf(absOf(item.rel, cwd));
      if (w && st && w.mtime === Math.round(st.mtimeMs) && w.size === st.size) continue;
      const prevHash = rec.lastTurnEnd && rec.lastTurnEnd.files && rec.lastTurnEnd.files[item.rel]
        ? rec.lastTurnEnd.files[item.rel].hash
        : null;
      if (prevHash && st && fileHash(absOf(item.rel, cwd)) === prevHash) continue;
      report.push(item);
    }

    rec.memoryStamp = snapshot.stamp;
    rec.memoryFiles = snapshot.files;
    rec.lastMemoryAt = now;
    rec.pendingExternal = [];
    if (!report.length) {
      saveState(this.state);
      return;
    }
    saveState(this.state);
    const merged = mergeExternal([], report);
    send(this.memoryNotice(merged, snapshot), {
      kind: 'memory',
      source: 'changed',
      files: merged.map((item) => item.rel),
    });
  }

  /**
   * 用户发消息、回合开始（turn/start）：立刻查一遍记忆，结果直接注入到
   * 这一轮的第一步 —— 模型开口前就能看到，不用等工具结果。
   */
  onTurnStart(agent, now) {
    if (!this.cfg.notify) return;
    if (!agent || isSubagent(agent)) return;
    this.checkMemory(agent, now, 'inject');
  }

  /** 直接塞进模型下一步的上下文（不唤醒、不排队）；拿不到 inject 就退回 pending。 */
  injectNow(agent, text) {
    const message = createUserMessage(text);
    try {
      if (agent && typeof agent.inject === 'function') {
        agent.inject(message);
        return true;
      }
    } catch {}
    this.queue(agent, text);
    return false;
  }

  /**
   * 提醒日志：每发一条看护提醒记一行（JSONL），攒基数用。
   * 只记事实（时间 / 会话 / 类型 / 来源 / 文件 / 投递方式），不判断对错；
   * 超过 2 MB 自动轮转成 `.1`，不会无限长。
   */
  logNotice(meta) {
    try {
      const file = noticeLogFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        const st = fs.statSync(file);
        if (st.size > NOTICE_LOG_MAX) {
          // 2026-12-18：.1 被占用时回退到带时间戳的名字，避免轮转永远失败、日志无限长
          const rotated = []
          try { fs.renameSync(file, file + '.1'); rotated.push(file + '.1') } catch {
            try { fs.renameSync(file, file + '.1.' + Date.now()); } catch {}
          }
          // 最多留 3 个轮转文件，清掉更老的（读目录失败就算了）
          try {
            const dir = path.dirname(file)
            const base = path.basename(file)
            const olds = fs.readdirSync(dir).filter((n) => n === base + '.1' || n.startsWith(base + '.1.')).sort()
            for (const n of olds.slice(0, Math.max(0, olds.length - 3))) {
              try { fs.rmSync(path.join(dir, n), { force: true }) } catch {}
            }
          } catch {}
        }
      } catch {}
      const line = JSON.stringify({
        at: new Date().toISOString(),
        kind: meta.kind || 'memory',
        source: meta.source || '',
        deliver: meta.deliver || 'queue',
        sessionId: meta.sessionId || null,
        files: Array.isArray(meta.files) ? meta.files.slice(0, 20) : [],
      });
      fs.appendFileSync(file, line + '\n', 'utf8');
    } catch {}
  }

  memoryNotice(latest, snapshot) {
    const shown = latest.slice(0, 5).map((item) => {
      const name = path.basename(item.rel);
      if (item.kind === 'new') return name + '（新）';
      if (item.kind === 'removed') return name + '（删）';
      return name;
    });
    const more = latest.length > 5 ? ` 等 ${latest.length} 份` : '';
    const when = snapshot.newest ? `（最新改动 ${hhmm(snapshot.newest)}）` : '';
    return [
      '【会话看护】记忆有更新：' + shown.join('、') + more + when + '。',
      '动手之前先扫一眼这几处，别拿旧记忆干活。',
    ].join('\n');
  }

  /**
   * 开场自查卡：只报「过期了该动」的两件事，都新鲜就返回空串。
   * opsDir 没配就跳过 —— 发布版不猜任何私事路径。
   */
  bootCard(cwd, now) {
    const dir = this.opsDir(cwd);
    if (!dir) return '';
    const lines = [];

    const house = readJson(path.join(dir, '.housekeeping.json'));
    const auditedAt = house && typeof house.lastAuditAt === 'string' ? Date.parse(house.lastAuditAt) : NaN;
    if (Number.isFinite(auditedAt) && now - auditedAt > this.cfg.auditHours * 3600e3) {
      lines.push('【会话看护】距上次体检 ' + gapText(now - auditedAt) + '，开工先跑一次体检。');
    }

    const market = readJson(path.join(dir, '.market-watch.json'));
    const items = market && Array.isArray(market.items) ? market.items : [];
    if (items.length) {
      const checkedAt = market && typeof market.lastCheckedAt === 'string' ? Date.parse(market.lastCheckedAt) : NaN;
      if (!Number.isFinite(checkedAt) || now - checkedAt > this.cfg.marketHours * 3600e3) {
        lines.push('【会话看护】社区市场有 ' + items.length + ' 个 PR 待看，去看一眼。');
      }
    }

    return lines.length ? lines.join('\n') : '';
  }

  opsDir(cwd) {
    if (!this.cfg.opsDir) return null;
    return path.isAbsolute(this.cfg.opsDir)
      ? this.cfg.opsDir
      : path.resolve(cwd || process.cwd(), this.cfg.opsDir);
  }

  /* ---------------- B. 自动总结 ---------------- */

  maybeSummary(agent, now) {
    const sid = sessionIdOf(agent);
    if (!sid) return;
    const rec = this.record(sid);

    const userMessages = countTurns(agent?.session);
    if (userMessages < this.cfg.minUserMessages) return;

    // 第一次见到这场会话：安静记个起点，别装上插件就朝所有老会话开炮
    if (rec.lastSummaryAt === undefined) {
      rec.lastSummaryAt = now;
      saveState(this.state);
      return;
    }

    const lastAt = rec.lastSummaryAt ?? 0;
    // 2026-12-13：拿「上一轮收工时间」当锚 —— 刚收工不久不催；只有上一轮结束时
    // 已经超过 summaryHours 没总结，下一次开工才催。
    const anchor = rec.lastTurnEnd && typeof rec.lastTurnEnd.at === 'number' ? rec.lastTurnEnd.at : now;
    if (anchor - lastAt < this.cfg.summaryHours * 3600e3) return;
    if (now - (rec.lastSummaryPromptAt ?? 0) < this.cfg.summaryCooldownMin * 60000) return;

    rec.lastSummaryPromptAt = now;
    // 2026-12-17 修（H7）：上次总结/催促时间记「现在」，不是过去锚点。
    // 原来记 anchor（13 小时前的收工时间）→ 写完总结过 1 小时冷却又被当成 13 小时没总结再催。
    rec.lastSummaryAt = now;
    saveState(this.state);

    const hours = lastAt ? Math.round((anchor - lastAt) / 3600e3) : Math.round(this.cfg.summaryHours);
    const lines = ['【会话看护】这场会话已经 ' + hours + ' 小时没总结了。'];
    if (this.opsDir(cwdOf(agent))) {
      lines.push(
        '现在跑一次总结命名，别问，直接做：',
        '',
        '  node 项目/已成型/dsh-restore/scripts/session-summary.mjs ' + shortId(sid) + ' "一眼能看懂的标题" "结论与关键发现，不写过程流水"',
        '',
        '写完回一句就行，不用展开。',
      );
    } else {
      lines.push('有空跑一次会话总结命名，把结论记下来，别让这段对话白白过去。');
    }
    this.logNotice({ kind: 'summary', source: 'turn-start', deliver: 'queue', sessionId: sid, files: [] });
    this.queue(agent, lines.join('\n'));
  }

  /* ---------------- 投递 ---------------- */

  deliver(agent, text) {
    const message = createUserMessage(text);
    try {
      if (this.cfg.wake && typeof agent.followup === 'function') {
        agent.followup(message);
        return true;
      }
      if (typeof agent.inject === 'function') {
        agent.inject(message);
        return true;
      }
      if (typeof agent.followup === 'function') {
        agent.followup(message);
        return true;
      }
    } catch (error) {
      this.lastError = String(error?.message || error);
    }
    return false;
  }

  record(sid) {
    const cur = this.state.sessions[sid];
    if (cur && typeof cur === 'object') return cur;
    const fresh = {};
    this.state.sessions[sid] = fresh;
    return fresh;
  }
}

/* ------------------------------------------------------------------ */
/* 状态（跨重启）                                                       */
/* ------------------------------------------------------------------ */

function readState() {
  const file = stateFile();
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && j.sessions && typeof j.sessions === 'object'
      ? { sessions: j.sessions }
      : { sessions: {} };
  } catch (e) {
    // 2026-12-17：坏状态文件先留一份 .corrupt-<ts> 备份，再按空状态继续（原来静默清空）
    try {
      if (fs.existsSync(file)) {
        const bak = `${file}.corrupt-${Date.now()}`;
        fs.copyFileSync(file, bak);
        console.error(`[session-keeper] 状态文件解析失败（${e?.message || e}），已备份到 ${bak}，按空状态继续`);
      }
    } catch {}
    return { sessions: {} };
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    // 2026-12-17：tmp + rename 原子写，避免写一半截断把全部会话基线丢掉
    const tmp = `${stateFile()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, stateFile());
  } catch (e) {
    console.error('[session-keeper] 状态写入失败：' + (e?.message || e));
  }
}

/* ------------------------------------------------------------------ */
/* 记忆快照                                                            */
/* ------------------------------------------------------------------ */

function defaultMemoryPaths(cwd) {
  const base = cwd || process.cwd();
  return [path.join(base, '记忆'), path.join(base, 'AGENTS.md')];
}

/**
 * 递归扫目录，把文本类文件收进 { 相对路径: mtimeMs }。
 * 相对 cwd 存（工作区外的路径保留绝对路径），报名字时好认。
 */
function collectFiles(target, cwd, out, seen = new Set()) {
  let st;
  try {
    // lstat：不跟随符号链接 / junction，避免把整盘当记忆目录扫
    st = fs.lstatSync(target);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) {
    if (MEMORY_EXT.has(path.extname(target).toLowerCase())) out[relOf(target, cwd)] = st.mtimeMs;
    return;
  }
  if (!st.isDirectory()) return;
  try {
    const real = fs.realpathSync(target).toLowerCase();
    if (seen.has(real)) return;
    seen.add(real);
  } catch {}
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    collectFiles(path.join(target, entry.name), cwd, out, seen);
  }
}

/** roots 里是否还有至少一个根路径存在（用于区分「全删」和「目录本身不在」） */
function rootsExist(roots, cwd) {
  for (const root of roots) {
    const abs = path.isAbsolute(root) ? root : path.resolve(cwd || process.cwd(), root);
    try { if (fs.existsSync(abs)) return true; } catch {}
  }
  return false;
}

function relOf(file, cwd) {
  const base = cwd || process.cwd();
  const rel = path.relative(base, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel;
}

/**
 * 返回 { stamp, count, newest, newestFile, files }。
 * stamp = 文件数 + 所有 mtime 之和 —— 改任何一份（哪怕不是最新的那个）都会变。
 */
function scanMemory(roots, cwd) {
  const files = {};
  for (const root of roots) {
    const abs = path.isAbsolute(root) ? root : path.resolve(cwd || process.cwd(), root);
    collectFiles(abs, cwd, files);
  }
  let count = 0;
  let sum = 0;
  let newest = 0;
  let newestFile = '';
  for (const [rel, mtime] of Object.entries(files)) {
    count += 1;
    sum += Math.round(mtime);
    if (mtime > newest) {
      newest = mtime;
      newestFile = rel;
    }
  }
  const sizes = {};
  for (const rel of Object.keys(files)) {
    const st = statOf(absOf(rel, cwd));
    if (st) sizes[rel] = st.size;
  }
  return { stamp: `${count}:${sum}`, count, newest, newestFile, files, sizes };
}

/** 跟上一次的快照比，返回变动过的文件（按 mtime 降序）。 */
function changedFiles(prev, next) {
  const out = [];
  const old = prev && typeof prev === 'object' ? prev : {};
  for (const [rel, mtime] of Object.entries(next)) {
    if (old[rel] === undefined) out.push({ rel, mtime, kind: 'new' });
    else if (old[rel] !== mtime) out.push({ rel, mtime, kind: 'changed' });
  }
  for (const [rel, mtime] of Object.entries(old)) {
    if (next[rel] === undefined) out.push({ rel, mtime, kind: 'removed' });
  }
  out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  return out;
}

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

/** 绝对路径 / 相对路径统一成绝对路径（相对 agent 的 cwd）。 */
function absOf(file, cwd) {
  return path.isAbsolute(file) ? file : path.resolve(cwd || process.cwd(), file);
}

function statOf(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function fileHash(file) {
  try {
    return createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/** 收工快照：每份文件的 size + hash，供下一轮「重读确认」用。 */
function snapshotHashes(snapshot, cwd) {
  const out = {};
  for (const rel of Object.keys(snapshot.files)) {
    out[rel] = {
      size: snapshot.sizes[rel] ?? 0,
      hash: fileHash(absOf(rel, cwd)),
    };
  }
  return out;
}

/** 把「别处改的」按路径去重合并。 */
function mergeExternal(prev, next) {
  const map = new Map();
  for (const item of Array.isArray(prev) ? prev : []) {
    if (item && item.rel) map.set(item.rel, item);
  }
  for (const item of Array.isArray(next) ? next : []) {
    if (item && item.rel) map.set(item.rel, item);
  }
  return [...map.values()];
}

function createUserMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'session-keeper',
      form: 'notice',
      summary: '会话看护',
    },
  });
}

function hhmm(ms) {
  try {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return String(ms);
  }
}

function gapText(ms) {
  if (ms >= 48 * 3600e3) return Math.round(ms / 86400e3) + ' 天';
  return Math.max(1, Math.round(ms / 3600e3)) + ' 小时';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function agentIdOf(agent) {
  try {
    if (agent?.id != null) return String(agent.id);
  } catch {}
  return null;
}

function sessionIdOf(agent) {
  try {
    if (typeof agent?.session?.id === 'string') return agent.session.id;
  } catch {}
  return agentIdOf(agent);
}

function cwdOf(agent) {
  const candidates = [
    agent?.session?.header?.cwd,
    agent?.session?.meta?.cwd,
    agent?.session?.cwd,
    agent?.workingDirectory,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function shortId(sid) {
  return String(sid || '').replace(/^session-/, '').slice(0, 8);
}

/** 会话日志里数轮次（每轮 = 一次用户输入）。日志结构不稳，拿不到就当 0。 */
function countTurns(session) {
  let events = [];
  try {
    if (Array.isArray(session?.log)) events = session.log;
    else if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents() || [];
  } catch {
    return 0;
  }
  // 2026-12-17 修（L1）：原来 turn/start 和 user/message 都 +1（插件注入的 notice 也算），
  // 一场 24 轮 / 75 条消息的会话被算成 99。现在优先数「真实用户消息」，
  // 拿不到来源信息就退回 turn/start。
  let turns = 0;
  let realUser = 0;
  for (const event of events) {
    try {
      if (event?.type === 'turn/start') turns += 1;
      if (event?.type === 'user/message') {
        const src = event?.data?.message?.source ?? event?.data?.source ?? event?.source;
        const kind = src?.kind;
        if (!kind || kind === 'user') realUser += 1;
      }
    } catch {}
  }
  return realUser || turns;
}
