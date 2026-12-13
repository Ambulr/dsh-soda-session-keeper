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

const STATE_FILE_NAME = 'dsh-session-keeper-state.json';

function stateFile() {
  // 显式覆盖给自测用，别让测试写真实的家目录
  const override = process.env.DSH_SESSION_KEEPER_STATE;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return path.join(os.homedir(), '.dsh', STATE_FILE_NAME);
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
    /** agentId -> { text, at } —— 等下一次工具结果附带的提醒 */
    this.pending = new Map();
    this.lastError = null;
  }

  setConfig(cfg) {
    this.cfg = cfg;
  }

  reset() {
    this.wasRunning.clear();
    this.lastRunningAt.clear();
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

      if (!running && was) this.flushOne(agent);
    }
  }

  /* ---------------- 提醒排队 ---------------- */

  queue(agent, text) {
    const id = agentIdOf(agent);
    if (!id) return;
    this.pending.set(id, { text, at: Date.now() });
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

  checkMemory(agent, now) {
    const sid = sessionIdOf(agent);
    if (!sid) return;
    const cwd = cwdOf(agent);
    const roots = this.cfg.memoryPaths.length ? this.cfg.memoryPaths : defaultMemoryPaths(cwd);
    const snapshot = scanMemory(roots, cwd);
    if (!snapshot.count) return;

    const rec = this.record(sid);
    // 有基线才算「老会话」；旧状态里只有 memoryStamp 没有 files 的，补一次基线、不误报全量
    const first = !rec.memoryStamp || !rec.memoryFiles;
    const changed = !first && rec.memoryStamp !== snapshot.stamp;

    if (first) {
      rec.memoryStamp = snapshot.stamp;
      rec.memoryFiles = snapshot.files;
      rec.lastMemoryAt = now;
      saveState(this.state);
      // 首次开工：不报文件数，报「开场自查卡」——体检 / 市场关注，都新鲜就闭嘴
      const card = this.bootCard(cwd, now);
      if (card) this.queue(agent, card);
      return;
    }

    if (!changed) return;

    // 不做时间冷却：只要快照跟上次提醒时不同，就是新改动，照报。
    // 防刷屏靠两件事：一次提醒合并所有变化、报完立即更新快照。
    const latest = changedFiles(rec.memoryFiles, snapshot.files);
    rec.memoryStamp = snapshot.stamp;
    rec.memoryFiles = snapshot.files;
    rec.lastMemoryAt = now;

    // 2026-12-13 优化（主人提的「自己刚改完也会报」）：
    // 变化文件的 mtime 全部不晚于「本会话最后一次 running 的时间」→ 这是本会话
    // 自己干活时写的（收尾写记忆、改环境事实），静默吸收、只记日志、不打扰；
    // 只有「本会话空闲期间别处改的」才报 —— 那一刻 mtime 会晚于最后 running 时间。
    const lastRunning = this.lastRunningAt.get(sid) ?? 0;
    const allDuringRun = latest.length > 0
      && latest.every((item) => (item.mtime || 0) <= lastRunning);
    if (allDuringRun) {
      rec.silentAt = now;
      rec.recentSilent = [
        ...(Array.isArray(rec.recentSilent) ? rec.recentSilent : []).slice(-2),
        { at: now, files: latest.slice(0, 5).map((item) => path.basename(item.rel)) },
      ];
      saveState(this.state);
      return;
    }

    saveState(this.state);
    this.queue(agent, this.memoryNotice(latest, snapshot));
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
    if (now - lastAt < this.cfg.summaryHours * 3600e3) return;
    if (now - (rec.lastSummaryPromptAt ?? 0) < this.cfg.summaryCooldownMin * 60000) return;

    rec.lastSummaryPromptAt = now;
    rec.lastSummaryAt = now;
    saveState(this.state);

    const hours = lastAt ? Math.round((now - lastAt) / 3600e3) : Math.round(this.cfg.summaryHours);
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
  try {
    const j = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return j && typeof j === 'object' && j.sessions && typeof j.sessions === 'object'
      ? { sessions: j.sessions }
      : { sessions: {} };
  } catch {
    return { sessions: {} };
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch {}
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
function collectFiles(target, cwd, out) {
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    return;
  }
  if (st.isFile()) {
    if (MEMORY_EXT.has(path.extname(target).toLowerCase())) out[relOf(target, cwd)] = st.mtimeMs;
    return;
  }
  if (!st.isDirectory()) return;
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    collectFiles(path.join(target, entry.name), cwd, out);
  }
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
  return { stamp: `${count}:${sum}`, count, newest, newestFile, files };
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
  let n = 0;
  for (const event of events) {
    try {
      if (event?.type === 'turn/start' || event?.type === 'user/message') n += 1;
    } catch {}
  }
  return n;
}
