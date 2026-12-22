/**
 * dsh-session-keeper — 会话看护（Host 半）
 *
 * 一个插件，两件事：
 *   唤醒 —— 会话开着且空闲够久时，用 agent.followup() 唤醒一次；
 *   看护 —— 开工时查记忆有没有变、开场自查、超时催总结；
 *          有未读提醒时，会话栏行尾亮一个空心环。
 *
 * 两者共用一个轮询循环（原来两个插件各跑一个 setInterval）。顺序：
 *   1. 看护先跑（状态转移：idle→running 查记忆；running→idle 立即发提醒）；
 *   2. 唤醒判定最后跑（唤醒造成的 idle→running 留到下一轮再查记忆）。
 *
 * 数据：
 *   配置 ~/.dsh/dsh-session-keeper.json（设置页保存的值覆盖 cordis 基线）
 *   状态 ~/.dsh/dsh-session-keeper-state.json（记忆快照 / 上次总结时间）
 *   路由 /dsh-session-keeper/state|config
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Proactive, agentIdOf, isSubagent } from './proactive.js';
import { Keeper } from './keeper.js';
import { DigestWatcher, normalizeDigest, DIGEST_DEFAULTS } from './digest.js';
import { normalizeQQArchive, archiveOldQQSessions, QQARCHIVE_DEFAULTS } from './qqarchive.js';
import { spawnSync } from 'node:child_process';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CONFIG_FILE = path.join(DSH_HOME, 'dsh-session-keeper.json');
const ROUTE_BASE = '/dsh-session-keeper';

export const name = 'dsh-session-keeper';
// webServer/connection 用来挂状态与设置路由；没有它们的 profile 里插件仍能巡视，只是没有界面。
export const inject = ['agents', 'webServer', 'connection', 'tools'];

export const DEFAULTS = {
  mode: 'act',
  intervalMin: 30,
  idleMin: 10,
  maxPerDay: 8,
  tickSec: 20,
  /**
   * sessionId -> true。只记「开着的」那些。
   * 没有全局总闸：插件装不装由 DSH 插件管理器决定，装上了就按会话走；
   * 新会话一律默认关闭，要在工具行按钮或设置页里手动开。
   */
  sessions: {},
  /** 看护总开关（记忆提醒 / 开场自查 / 催总结）。默认关，避免升级后突然多出提醒。 */
  notify: false,
  summaryHours: 12,
  summaryCooldownMin: 60,
  minUserMessages: 2,
  auditHours: 24,
  marketHours: 6,
  /** 记忆监控路径；空 = 自动用 <cwd>/记忆 + <cwd>/AGENTS.md */
  memoryPaths: [],
  /** dsh-restore 目录；空 = 自查卡跳过、总结命令只给通用提示 */
  opsDir: '',
  /** 提醒挂到工具结果后等多久还没被取走，就直接 followup 兜底（秒） */
  pendingTtlSec: 30,
  /** true = followup 唤醒；false = inject 只塞上下文 */
  wake: true,
  /** 2026-12-23（2.4.0）选配 digest：非主根会话抓包 → spool → 每日首次巡检入队（默认关；不发 QQ、不调模型） */
  digest: { ...DIGEST_DEFAULTS },
  /** 2026-12-23（2.5.0）选配：QQ 公开根自动封存（默认关；满期+有效总结才搬，白名单/活 agent 不搬） */
  qqArchive: { ...QQARCHIVE_DEFAULTS },
};

export function apply(ctx, config) {
  const patchConfig = config && typeof config === 'object' ? config : {};
  // 设置页写的那份优先于 patch；patch 优先于内置默认值。
  const cfg = normalize({ ...DEFAULTS, ...patchConfig, ...readConfigFile() });
  const keeper = new SessionKeeper(ctx, cfg, patchConfig);
  const digest = new DigestWatcher(() => keeper.cfg);
  ctx.effect(() => keeper.start());
  // 2026-12-23（2.5.0）选配：QQ 公开根自动封存 —— 每 10 分钟看一眼（节流 1 小时），默认关
  if (typeof ctx.effect === 'function') {
    const qqStateFile = path.join(DSH_HOME, 'keeper-qqarchive-state.json');
    const runQQArchive = () => {
      try {
        const cfgNow = keeper.cfg || {};
        const qa = normalizeQQArchive(cfgNow.qqArchive);
        if (!qa.enabled || !qa.archiveDir) return;
        const base = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
        const liveRoot = qa.liveRoot || path.join(base, 'sessions', '--Z-dsh-home-qq-public-workspace--');
        let st = {}; try { st = JSON.parse(fs.readFileSync(qqStateFile, 'utf8')); } catch {}
        const now = Date.now();
        if (st.lastAt && now - st.lastAt < 3600e3) return;
        let liveIds = [];
        try { liveIds = (keeper.liveAgents ? keeper.liveAgents() : []).map((a) => a?.session?.id).filter(Boolean); } catch {}
        const res = archiveOldQQSessions({ liveRoot, archiveDir: qa.archiveDir, afterHours: qa.afterHours, whitelist: qa.whitelist, liveIds, now });
        st = { lastAt: now, at: new Date(now).toISOString(), moved: res.moved, fresh: res.fresh, whitelisted: res.whitelisted, live: res.live, pendingSummary: res.pendingSummary, failed: res.failed };
        try { fs.writeFileSync(qqStateFile, JSON.stringify(st, null, 1), 'utf8'); } catch {}
        if (res.moved.length && qa.indexScript) { try { spawnSync(process.execPath, [qa.indexScript, 'index'], { stdio: 'ignore', timeout: 60000 }); } catch {} }
      } catch (error) { try { keeper.keeper.lastError = 'qqArchive: ' + String(error?.message || error); } catch {} }
    };
    ctx.effect(() => {
      const timer = setInterval(runQQArchive, 10 * 60 * 1000);
      if (timer.unref) timer.unref();
      runQQArchive();
      return () => { try { clearInterval(timer); } catch {} };
    });
  }
  ctx.tools.register(makeAutoWakeTool(keeper));

  // 提醒优先挂到「工具结果」后面（和 todo-nag 同一套 tools/post-execute 机制）：
  // 模型下一次工具调用返回时，就在结果里看到提醒，不用等这一轮跑完。
  if (typeof ctx.on === 'function') {
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const downstream = await next();
      try {
        const agent = exec?.agent;
        if (!agent || isSubagent(agent)) return downstream;
        // 写账：本会话自己写过的文件，收工时用来区分「自己改的」和「别处改的」
        const written = extractWritePaths(exec?.name, exec?.arguments);
        if (written.length) keeper.keeper.recordWrite(agent, written, Date.now());
        const message = keeper.keeper.takePending(agent);
        if (!message) return downstream;
        const additionalContexts = [message, ...(downstream?.additionalContexts ?? [])];
        if (downstream?.kind === 'block') {
          return { kind: 'block', feedback: downstream.feedback, additionalContexts };
        }
        return { ...downstream, additionalContexts };
      } catch (error) {
        keeper.keeper.lastError = String(error?.message || error);
        return downstream;
      }
    });
  }

  // 用户发消息、回合开始的那一刻：立刻查记忆，直接注入到这一轮的第一步。
  // 这是「开工开头就能看到」——不用等下一个工具结果，也不靠轮询撞运气。
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try { if (digest && event) digest.onEvent(session, event); } catch (error) { keeper.keeper.lastError = 'digest: ' + String(error?.message || error); }
      try {
        if (!event || event.type !== 'turn/start') return;
        const sid = typeof session?.id === 'string' ? session.id : '';
        if (!sid) return;
        const agent = keeper.liveAgents().find((item) => item?.session?.id === sid) || null;
        if (!agent) return;
        keeper.keeper.onTurnStart(agent, Date.now());
      } catch (error) {
        keeper.keeper.lastError = String(error?.message || error);
      }
    });
  }

  return keeper;
}

/**
 * 从写文件类工具的参数里取出目标路径。
 * 认三种：write / edit（file_path）、apply_patch（patch 文本里的 File: 行）。
 * 认不出的（命令里顺手写文件）不记，收工时按「无法证实」处理。
 */
function extractWritePaths(name, args) {
  if (!args || typeof args !== 'object') return [];
  if (name === 'write' || name === 'edit') {
    const p = typeof args.file_path === 'string' ? args.file_path : args.path;
    return typeof p === 'string' && p.trim() ? [p.trim()] : [];
  }
  if (name === 'apply_patch') {
    const input = typeof args.input === 'string' ? args.input : '';
    const out = [];
    for (const match of input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
      const p = match[1].trim();
      if (p) out.push(p);
    }
    return out;
  }
  return [];
}

export function normalize(config) {
  const raw = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const num = (value, fallback, min) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const paths = Array.isArray(raw.memoryPaths)
    ? raw.memoryPaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  return {
    mode: raw.mode === 'talk' ? 'talk' : 'act',
    intervalMin: Math.max(1, Math.trunc(num(raw.intervalMin, DEFAULTS.intervalMin, 1))),
    idleMin: Math.max(1, Math.trunc(num(raw.idleMin, DEFAULTS.idleMin, 1))),
    maxPerDay: Math.max(1, Math.trunc(num(raw.maxPerDay, DEFAULTS.maxPerDay, 1))),
    tickSec: Math.max(5, Math.trunc(num(raw.tickSec, DEFAULTS.tickSec, 5))),
    sessions: normalizeSessions(raw.sessions),
    notify: raw.notify === true,
    digest: normalizeDigest(raw.digest),
    qqArchive: normalizeQQArchive(raw.qqArchive),
    summaryHours: Math.max(1, Math.trunc(num(raw.summaryHours, DEFAULTS.summaryHours, 1))),
    summaryCooldownMin: Math.max(5, Math.trunc(num(raw.summaryCooldownMin, DEFAULTS.summaryCooldownMin, 5))),
    minUserMessages: Math.max(1, Math.trunc(num(raw.minUserMessages, DEFAULTS.minUserMessages, 1))),
    auditHours: Math.max(1, Math.trunc(num(raw.auditHours, DEFAULTS.auditHours, 1))),
    marketHours: Math.max(1, Math.trunc(num(raw.marketHours, DEFAULTS.marketHours, 1))),
    memoryPaths: paths,
    opsDir: typeof raw.opsDir === 'string' ? raw.opsDir.trim() : '',
    pendingTtlSec: Math.max(5, Math.trunc(num(raw.pendingTtlSec, DEFAULTS.pendingTtlSec, 5))),
    wake: raw.wake !== false,
  };
}

/** 只留 true 的那些；字符串、数字、对象一律丢掉，免得旧配置把你带沟里。 */
function normalizeSessions(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, flag] of Object.entries(value)) {
    if (typeof key !== 'string' || !key) continue;
    if (flag === true) out[key] = true;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 编排                                                                */
/* ------------------------------------------------------------------ */

export class SessionKeeper {
  constructor(ctx, cfg, patchConfig = {}) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.patchConfig = patchConfig;
    this.proactive = new Proactive(ctx, cfg);
    this.keeper = new Keeper(ctx, cfg);
    this.timer = null;
    this.lastError = null;
  }

  start() {
    this.startTimer();
    const disposeRoutes = this.registerRoutes();
    return () => {
      try {
        clearInterval(this.timer);
      } catch {}
      this.timer = null;
      try {
        disposeRoutes();
      } catch {}
      this.proactive.stop();
      this.keeper.reset();
    };
  }

  startTimer() {
    if (this.timer) {
      try {
        clearInterval(this.timer);
      } catch {}
    }
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.lastError = String(error?.message || error);
        try {
          this.ctx?.logger?.warn?.('[session-keeper] 巡视出错：' + this.lastError);
        } catch {}
      }
    }, this.cfg.tickSec * 1000);
    this.timer.unref?.();
  }

  /** 一个 tick 同时驱动看护与唤醒。测试可以直接传 agents/now。 */
  tick(agents, now) {
    now = now ?? Date.now();
    agents = agents ?? this.liveAgents();
    this.keeper.track(agents, now);
    this.proactive.tick(agents, now);
  }

  liveAgents() {
    let list = [];
    try {
      const service = this.service('agents');
      if (service && typeof service.list === 'function') list = service.list() || [];
    } catch (error) {
      this.lastError = String(error?.message || error);
    }
    return list.filter((agent) => agent && !isSubagent(agent));
  }

  applyConfig(cfg) {
    this.cfg = cfg;
    this.proactive.setConfig(cfg);
    this.keeper.setConfig(cfg);
  }

  setSession(sessionId, value) {
    if (!sessionId) return false;
    const next = { ...this.cfg.sessions };
    if (value === true) next[sessionId] = true;
    else delete next[sessionId];
    this.applyConfig({ ...this.cfg, sessions: next });
    return this.persist();
  }

  persist() {
    try {
      writeConfigFile(publicConfig(this.cfg));
      return true;
    } catch (e) {
      this.lastError = '配置写入失败：' + (e?.message || e);
      return false;
    }
  }

  server() {
    return this.service('webServer');
  }

  service(key) {
    try {
      if (typeof this.ctx.get === 'function') {
        const value = this.ctx.get(key);
        if (value) return value;
      }
    } catch {}
    return this.ctx?.[key];
  }

  rejectUntrusted(req, res) {
    try {
      const conn = this.service('connection');
      if (!conn || typeof conn.requestRejection !== 'function') return false;
      const code = conn.requestRejection(req);
      if (code === undefined || code === null || code === false) return false;
      res.statusCode = typeof code === 'number' ? code : 403;
      res.end();
      return true;
    } catch {
      return false;
    }
  }

  snapshot() {
    return {
      ...this.proactive.snapshot(),
      config: publicConfig(this.cfg),
      keepNotify: this.cfg.notify,
      /** 会话栏「未读提醒」点直接查这个。 */
      unread: this.keeper.pendingSnapshot(),
    };
  }

  registerRoutes() {
    const server = this.server();
    if (!server || typeof server.register !== 'function') {
      this.ctx?.logger?.warn?.('[session-keeper] 当前 profile 没有 webServer：设置页和对话框按钮不可用（巡视本身照常）');
      return () => {};
    }
    const wrap = (route) => {
      const inner = route.handler;
      return {
        ...route,
        handler: async (req, res) => {
          if (this.rejectUntrusted(req, res)) return;
          try {
            return await inner(req, res);
          } catch (error) {
            this.sendJson(res, 500, { ok: false, error: String(error?.message || error) });
          }
        },
      };
    };
    const disposers = [];
    disposers.push(server.register(wrap({
      kind: 'exact',
      path: ROUTE_BASE + '/state',
      handler: (req, res) => this.sendJson(res, 200, this.snapshot()),
    })));
    disposers.push(server.register(wrap({
      kind: 'exact',
      path: ROUTE_BASE + '/config',
      handler: (req, res) => this.handleConfig(req, res),
    })));
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch {}
      }
    };
  }

  sendJson(res, code, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(body.length),
    });
    res.end(body);
  }

  async handleConfig(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      this.sendJson(res, 200, {
        ok: true,
        config: publicConfig(this.cfg),
        defaults: publicConfig(normalize(DEFAULTS)),
      });
      return;
    }
    if (method !== 'POST') {
      this.sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const body = await readJson(req);
    if (!body || typeof body !== 'object') {
      this.sendJson(res, 400, { ok: false, error: 'invalid json' });
      return;
    }

    // 单个会话开关：会话栏与工具行按钮都走这条，避免整份 sessions 来回覆盖。
    if (body.action === 'session') {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
      if (!sessionId) {
        this.sendJson(res, 400, { ok: false, error: '缺少 sessionId' });
        return;
      }
      const ok = this.setSession(sessionId, body.value === true ? true : body.value === false ? false : null);
      if (!ok) {
        this.sendJson(res, 500, { ok: false, error: this.lastError || '写入配置失败' });
        return;
      }
      this.sendJson(res, 200, { ok: true, config: publicConfig(this.cfg), state: this.snapshot() });
      return;
    }

    if (body.action === 'reset') {
      const defaults = publicConfig(normalize(DEFAULTS));
      // 2026-12-17：不再把默认空值写进配置文件（会把 cordis patch 里的 opsDir/memoryPaths
      // 永久盖成空串）。直接删配置文件，让 patchConfig + DEFAULTS 生效。
      try {
        if (fs.existsSync(CONFIG_FILE)) fs.rmSync(CONFIG_FILE, { force: true });
      } catch (e) {
        this.sendJson(res, 500, { ok: false, error: '恢复默认失败：' + (e?.message || e) });
        return;
      }
      this.applyConfig(normalize({ ...DEFAULTS, ...this.patchConfig }));
      this.proactive.lastFireAt = Date.now();
      this.startTimer();
      this.sendJson(res, 200, { ok: true, config: publicConfig(this.cfg), defaults });
      return;
    }

    if (body.action === 'trigger') {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
      const result = this.proactive.triggerNow(sessionId || null);
      this.sendJson(res, result.ok ? 200 : 409, { ...result, state: this.snapshot() });
      return;
    }

    const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
    const next = { ...publicConfig(this.cfg), ...pickKnown(patch) };
    // 2026-12-17：普通保存不再接受 sessions 整表覆盖（会话开关只走 action:'session'）
    let saved;
    try {
      saved = writeConfigFile(next);
    } catch (e) {
      this.sendJson(res, 500, { ok: false, error: '写入配置失败：' + (e?.message || e) });
      return;
    }
    this.applyConfig(normalize({ ...DEFAULTS, ...this.patchConfig, ...saved }));
    this.startTimer();
    this.sendJson(res, 200, {
      ok: true,
      config: publicConfig(this.cfg),
      defaults: publicConfig(normalize(DEFAULTS)),
      state: this.snapshot(),
    });
  }
}

/* ------------------------------------------------------------------ */
/* 配置读写                                                            */
/* ------------------------------------------------------------------ */

const CONFIG_KEYS = [
  'mode', 'intervalMin', 'idleMin', 'maxPerDay', 'tickSec', 'sessions',
  'notify', 'summaryHours', 'summaryCooldownMin', 'minUserMessages',
  'auditHours', 'marketHours', 'memoryPaths', 'opsDir', 'pendingTtlSec', 'wake',
];

export function publicConfig(cfg) {
  const out = {};
  for (const key of CONFIG_KEYS) out[key] = cfg[key];
  return out;
}

function pickKnown(patch) {
  const out = {};
  for (const key of CONFIG_KEYS) {
    if (key === 'sessions') continue; // 会话开关单独走 action:'session'
    if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
  }
  return out;
}

function readConfigFile() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeConfigFile(next) {
  // 2026-12-17：写盘失败不再吞掉（原来接口仍返回 ok:true，重启后配置全丢）
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
  return next;
}

function readJson(req) {
  return new Promise((resolve) => {
    // 2026-12-17：按 Buffer 收集再解码（逐块 += chunk 会把多字节汉字从中间切开），
    // 超 64KB 不再 destroy（在已销毁 socket 上写 400 会二次异常）
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        tooBig = true;
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    req.on('end', () => {
      if (tooBig) { resolve(null); return; }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/* ------------------------------------------------------------------ */
/* 工具：只开关「当前会话」的自动唤醒                                    */
/* 2026-12-13 从 auto-wake 迁来：QQ 自定义菜单发一句指令，模型调它开关当前会话 */
/* 不暴露任意 sessionId —— 只认 exec.agent 自己的 id，改不到别人的会话。     */
/* ------------------------------------------------------------------ */

function makeAutoWakeTool(keeper) {
  return {
    name: 'auto_wake_set',
    description:
      '开关当前会话的自动唤醒。开启后，当前会话空闲够久会被自动唤醒一次；关闭后不再自动唤醒。'
      + '只影响当前会话，不改其他会话，也不动全局设置。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true 开启，false 关闭' },
      },
      required: ['enabled'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['ok', 'sessionId', 'enabled'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `当前会话的自动唤醒已${value.enabled ? '开启' : '关闭'}。`
          : '没拿到当前会话，自动唤醒没有改动。',
      }],
    },
    async execute(args, exec) {
      const enabled = args?.enabled === true;
      const sessionId = agentIdOf(exec?.agent);
      if (!sessionId) return { ok: false, sessionId: '', enabled: false };
      // 走 SessionKeeper.setSession：同步 proactive / keeper 两份 cfg 并落盘，
      // 否则工具开关只改到唤醒实例，设置页读到的还是旧值、重启后丢失。
      const ok = keeper.setSession(sessionId, enabled);
      return { ok, sessionId, enabled };
    },
  };
}
