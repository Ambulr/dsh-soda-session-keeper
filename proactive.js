/**
 * 唤醒半：给「会话」装一个独立的自启开关。
 *
 * 某个会话开着、并且闲得够久时，插件顺着官方通道把它唤醒一次，
 * 由模型自己决定要不要说话、要不要继续干活。
 *
 * 怎么唤醒：不编事件、不碰会话日志，走官方通道——
 *   ctx.agents.list() 找到实时 agent → 判 idle + 安静够久 → agent.followup(message)。
 * `followup()` 是「排队一条下一轮提示词并唤醒驱动器」；`inject()` 只塞上下文不唤醒。
 *
 * 为什么轮询而不是监听事件：需要的是「这个 agent 安静了多久」。轮询时只要它
 * 不是 idle 就把时间戳刷成 now，一旦转 idle 时间戳就停住，差值就是安静时长；
 * 不依赖 agent/status 的载荷结构，升级也不会踩空。
 */
import { randomUUID } from 'node:crypto';

export class Proactive {
  constructor(ctx, cfg) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.timer = null;
    /** agentId -> 最后一次「不是 idle」的时间戳 */
    this.lastActive = new Map();
    this.lastFireAt = Date.now();
    this.dayKey = dayKeyOf(Date.now());
    this.firedToday = 0;
    /** sessionId -> 最近一次唤醒的时间戳 */
    this.lastFireBySession = new Map();
    this.history = [];
    this.lastError = null;
  }

  setConfig(cfg) {
    this.cfg = cfg;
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
          this.ctx?.logger?.warn?.('[session-keeper] 唤醒巡视出错：' + this.lastError);
        } catch {}
      }
    }, this.cfg.tickSec * 1000);
    this.timer.unref?.();
  }

  stop() {
    try {
      clearInterval(this.timer);
    } catch {}
    this.timer = null;
    this.lastActive.clear();
    this.lastFireBySession.clear();
  }

  /* ---------------- 巡视 ---------------- */

  tick(agents, now) {
    now = now ?? Date.now();
    agents = agents ?? this.liveAgents();
    this.rollDay(now);
    for (const agent of agents) {
      const id = agentIdOf(agent);
      if (!id) continue;
      if (agent.status !== 'idle') this.lastActive.set(id, now);
      else if (!this.lastActive.has(id)) this.lastActive.set(id, now);
    }

    if (now - this.lastFireAt < this.cfg.intervalMin * 60000) return;
    if (this.firedToday >= this.cfg.maxPerDay) return;

    const target = this.pickTarget(agents, now);
    if (!target) return;
    const id = agentIdOf(target);
    const quietMs = now - (this.lastActive.get(id) ?? now);
    if (quietMs < this.cfg.idleMin * 60000) return;

    this.fire(target, now, quietMs);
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

  service(key) {
    try {
      if (typeof this.ctx.get === 'function') {
        const value = this.ctx.get(key);
        if (value) return value;
      }
    } catch {}
    return this.ctx?.[key];
  }

  pickTarget(agents, now = Date.now(), minIdleMs = this.cfg.idleMin * 60000) {
    const idle = agents.filter((agent) => {
      const id = agentIdOf(agent);
      // 2026-12-17 修：先按空闲时长过滤再挑「最近活跃」—— 原来先挑最近活跃再判门槛，
      // 刚闲下来的会话会把安静很久的其它会话全挡住（饿死）。
      const last = this.lastActive.get(id);
      const quiet = now - (last ?? now);
      return agent.status === 'idle' && id && this.sessionEnabled(id) && quiet >= minIdleMs;
    });
    if (idle.length === 0) return null;
    // 最近活跃的优先。多会话时把话喊给一个你根本没在看的旧会话，既看不见又白烧一轮。
    idle.sort((a, b) => {
      const ta = this.lastActive.get(agentIdOf(a)) ?? 0;
      const tb = this.lastActive.get(agentIdOf(b)) ?? 0;
      return tb - ta;
    });
    return idle[0];
  }

  fire(agent, now, quietMs, manual = false) {
    const text = buildPrompt(this.cfg, now, quietMs, this.firedToday + 1);
    const message = createUserMessage(text);
    let ok = false;
    let error = null;
    try {
      if (typeof agent.followup === 'function') {
        agent.followup(message);
        ok = true;
      } else {
        error = 'agent.followup 不可用';
      }
    } catch (err) {
      error = String(err?.message || err);
    }
    if (!ok) {
      this.lastError = error;
      return false;
    }
    // 2026-12-17：手动触发不消耗当天配额、也不推后下一次自动判定
    if (!manual) {
      this.lastFireAt = now;
      this.firedToday += 1;
    }
    const id = agentIdOf(agent);
    if (id) {
      this.lastActive.set(id, now);
      this.lastFireBySession.set(id, now);
    }
    this.history.push({
      at: now,
      quietMin: Math.max(1, Math.round(quietMs / 60000)),
      nth: this.firedToday,
      sessionId: id,
      ok: true,
    });
    if (this.history.length > 40) this.history.shift();
    return true;
  }

  /** 手动来一次（设置页按钮）。不受间隔与每日上限约束，但仍只挑开着的会话。 */
  triggerNow(sessionId) {
    const agents = this.liveAgents();
    let target = null;
    if (sessionId) {
      target = agents.find((agent) => agentIdOf(agent) === sessionId && agent.status === 'idle') || null;
      if (!target) return { ok: false, error: '该会话当前不处于空闲状态，无法触发' };
      if (!this.sessionEnabled(sessionId)) return { ok: false, error: '该会话尚未开启自动唤醒' };
    } else {
      target = this.pickTarget(agents, Date.now(), 0);
      if (!target) return { ok: false, error: '当前没有已开启且空闲的会话，无法触发' };
    }
    const now = Date.now();
    const id = agentIdOf(target);
    const quietMs = now - (this.lastActive.get(id) ?? now);
    const fired = this.fire(target, now, quietMs, true);
    return fired
      ? { ok: true, quietMin: Math.max(1, Math.round(quietMs / 60000)) }
      : { ok: false, error: this.lastError || '唤醒失败' };
  }

  sessionEnabled(sessionId) {
    if (!sessionId) return false;
    return this.cfg.sessions[sessionId] === true;
  }

  setSession(sessionId, value) {
    if (!sessionId) return false;
    const next = { ...this.cfg.sessions };
    if (value === true) next[sessionId] = true;
    else delete next[sessionId];
    this.cfg = { ...this.cfg, sessions: next };
    return true;
  }

  rollDay(now) {
    const key = dayKeyOf(now);
    if (key === this.dayKey) return;
    this.dayKey = key;
    this.firedToday = 0;
  }

  /* ---------------- 状态快照 ---------------- */

  snapshot() {
    const now = Date.now();
    const agents = this.liveAgents().map((agent) => {
      const id = agentIdOf(agent);
      const last = this.lastActive.get(id) ?? null;
      return {
        id,
        title: titleOf(agent),
        status: agent.status ?? null,
        quietMin: last === null ? null : Math.max(0, Math.round((now - last) / 60000)),
        enabled: this.sessionEnabled(id),
      };
    });
    const intervalMs = this.cfg.intervalMin * 60000;
    const nextFireAt = this.lastFireAt + intervalMs;
    return {
      ok: true,
      updatedAt: now,
      firedToday: this.firedToday,
      dayKey: this.dayKey,
      nextFireAt,
      nextInMin: Math.max(0, Math.round((nextFireAt - now) / 60000)),
      agents,
      enabledSessions: Object.keys(this.cfg.sessions).filter((id) => this.cfg.sessions[id] === true),
      sessions: this.cfg.sessions,
      history: this.history.slice(-8),
      lastError: this.lastError,
    };
  }

  reset() {
    this.lastActive.clear();
    this.lastFireBySession.clear();
    this.history = [];
    this.firedToday = 0;
    this.lastFireAt = Date.now();
    this.dayKey = dayKeyOf(Date.now());
    this.lastError = null;
  }
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

export function createUserMessage(text, summary = '自动唤醒') {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'proactive',
      form: 'notice',
      summary,
    },
  });
}

/**
 * 唤醒词。这是写进会话历史的用户角色消息，用户也看得到，措辞按设置页标准来。
 * 三条要求：① 说明这是自动唤醒而不是用户提问；② 讲清当前允许的动作范围；
 * ③ 明确允许「无事可做」，否则每次都要硬凑内容。
 */
export function buildPrompt(cfg, now, quietMs, nth) {
  const d = new Date(now);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const quiet = Math.max(1, Math.round(quietMs / 60000));
  const scope = cfg.mode === 'act'
    ? '当前允许：读取文件、执行命令、修改内容，也可以仅输出文字。'
    : '当前仅允许输出文字：可以查看，但不要修改任何文件。';
  return [
    `【自动唤醒 · ${hh}:${mm}】会话已空闲 ${quiet} 分钟，这是今天第 ${nth} 次自动唤醒，不是用户发来的提问。`,
    scope,
    '有想说的就说，有想做的就做；没有需要处理的事，简短说明一句即可，不必凑内容。',
  ].join('\n');
}

export function agentIdOf(agent) {
  try {
    if (agent?.id != null) return String(agent.id);
  } catch {}
  return null;
}

/** 会话标题只用于设置页列表，拿不到就算了，别让它拖垮快照。 */
export function titleOf(agent) {
  try {
    const session = agent?.session;
    const candidates = [
      session?.header?.title,
      session?.meta?.title,
      session?.title,
    ];
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 80);
    }
  } catch {}
  return null;
}

export function isSubagent(agent) {
  try {
    if (!agent) return false;
    // 2026-12-17 修（H1）：DSH 真实 Agent 没有 parent/depth 字段。
    // 官方判深度是 dsh-subagent 的 delegationDepthOf：
    //   Math.max(agent.session.header.delegationDepth ?? 0, agent.options.subagentDepth ?? 0)
    // 子代理 header 另有 origin:'subagent' 和 parentSession。
    const h = agent.session?.header || agent.session || {};
    if (h.origin === 'subagent') return true;
    if (h.parentSession != null || h.parentSessionId != null) return true;
    const dh = Number(h.delegationDepth ?? 0);
    if (Number.isFinite(dh) && dh > 0) return true;
    const od = Number(agent.options?.subagentDepth ?? 0);
    if (Number.isFinite(od) && od > 0) return true;
    // 兼容旧字段（测试 mock / 旧版）
    if (agent.parent != null) return true;
    if (typeof agent.depth === 'number' && agent.depth > 0) return true;
    if (typeof agent.delegationDepth === 'number' && agent.delegationDepth > 0) return true;
    if (typeof agent.parentSessionId === 'string' && agent.parentSessionId) return true;
  } catch {}
  return false;
}

export function dayKeyOf(ts) {
  const d = new Date(ts);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}
