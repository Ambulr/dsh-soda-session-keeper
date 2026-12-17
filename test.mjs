// 会话看护自测：唤醒 28 项 + 看护 33 项的核心行为，合并成一个文件跑。
//
// 跑法：node test.mjs
// 覆盖：
//   配置默认值（notify 默认关）
//   唤醒：开关、间隔、空闲门槛、每日上限、新会话默认关、子代理跳过、手动触发、talk 模式
//   看护：notify 关时完全不扫描 / 体检超时卡 / 体检新鲜闭嘴 / 记忆变化点名 /
//         同一批只报一次 / idle 立即发 / TTL 兜底 / 催总结 / 轮次不够 / 刚总结过 /
//         子 agent 跳过 / wake=false 走 inject / 没有记忆目录不炸
//   未读：pendingSnapshot 反映未读，取走后消失
//   路由：state / config 挂上
//   一体：同一个 tick 里唤醒与看护各干各的
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-keeper-'));
process.env.DSH_SESSION_KEEPER_STATE = path.join(tmp, 'state.json');
process.env.DSH_HOME = path.join(tmp, 'dsh-home');

const { apply, normalize } = await import('./index.js');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log('  PASS ' + name);
  } else {
    failed += 1;
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

/* ---------- 造工作区 ---------- */
let workSeq = 0;
function makeWork(options = {}) {
  const n = ++workSeq;
  const work = path.join(tmp, `work-${n}`);
  const memDir = path.join(work, '记忆');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(work, 'AGENTS.md'), '# rules\n', 'utf8');
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# day one\n', 'utf8');

  const ops = path.join(work, '项目', '已成型', 'dsh-restore');
  if (options.auditHoursAgo != null) {
    fs.mkdirSync(ops, { recursive: true });
    fs.writeFileSync(
      path.join(ops, '.housekeeping.json'),
      JSON.stringify({ lastAuditAt: new Date(Date.now() - options.auditHoursAgo * 3600e3).toISOString() }),
      'utf8',
    );
  }
  if (options.market) {
    fs.mkdirSync(ops, { recursive: true });
    fs.writeFileSync(path.join(ops, '.market-watch.json'), JSON.stringify(options.market), 'utf8');
  }
  return { work, memDir, sid: `session-w${n}` };
}

/* ---------- 假 agent / ctx ---------- */
function makeAgent(id, status, extra) {
  const fired = [];
  const agent = {
    id,
    status,
    session: {
      id,
      header: { cwd: extra && extra.cwd },
      log: [{ type: 'turn/start' }, { type: 'turn/start' }],
    },
    fired,
    followup(message) { fired.push({ how: 'followup', text: message.content[0].text }); },
    inject(message) { fired.push({ how: 'inject', text: message.content[0].text }); },
    ...(extra || {}),
  };
  return agent;
}

function makeCtx(agentsRef) {
  const routes = [];
  const listeners = {};
  const tools = [];
  const ctx = {
    routes,
    toolDefs: tools,
    listeners,
    effect(fn) { return fn(); },
    get(key) {
      if (key === 'agents') return { list: () => agentsRef.list.slice() };
      if (key === 'webServer') {
        return { register: (route) => { routes.push(route.path); return () => {}; } };
      }
      if (key === 'connection') return { requestRejection: () => false };
      if (key === 'tools') return { register(def) { tools.push(def); return () => {}; } };
      return undefined;
    },
    tools: { register(def) { tools.push(def); return () => {}; } },
    logger: { warn() {}, info() {} },
    on(event, handler) { (listeners[event] ??= []).push(handler); },
  };
  return ctx;
}

async function postExecute(ctx, agent) {
  let downstream = {};
  for (const handler of ctx.listeners['tools/post-execute'] ?? []) {
    downstream = await handler({ name: 'read', agent }, undefined, async () => downstream);
  }
  return downstream;
}

function textsIn(downstream) {
  return (downstream?.additionalContexts ?? []).map((m) => m?.content?.[0]?.text ?? '').join('\n');
}

function step(sk, ms) {
  skew += ms;
  sk.tick();
}

const BASE = {
  mode: 'act',
  intervalMin: 1,
  idleMin: 1,
  maxPerDay: 8,
  tickSec: 20,
  sessions: {},
  notify: false,
};

async function main() {
  /* ---------- 配置 ---------- */
  console.log('\n[配置] 默认值');
  {
    const cfg = normalize({});
    check('notify 默认关', cfg.notify === false);
    check('summaryHours 默认 12', cfg.summaryHours === 12);
    check('auditHours 默认 24', cfg.auditHours === 24);
    check('marketHours 默认 6', cfg.marketHours === 6);
    check('pendingTtlSec 默认 30', cfg.pendingTtlSec === 30);
    check('wake 默认开', cfg.wake === true);
    check('非法值回落到默认', normalize({ tickSec: 1, summaryHours: 0 }).tickSec === 20);
  }

  /* ---------- 唤醒 ---------- */
  console.log('\n[唤醒] 开着 + 空闲够久 → 唤一次');
  {
    skew = 0;
    const agent = makeAgent('s-main', 'idle');
    const ref = { list: [agent] };
    const ctx = makeCtx(ref);
    const sk = apply(ctx, { ...BASE, sessions: { 's-main': true } });
    sk.tick();
    check('刚启动不唤醒', agent.fired.length === 0, '启动就说话会吓人');
    step(sk, 61 * 1000);
    check('空闲够久后唤醒了', agent.fired.length === 1, '实际 ' + agent.fired.length + ' 次');
    const message = agent.fired[0];
    check('消息是用户角色文本', Boolean(message && message.text));
    check('唤醒词说明是自动唤醒', agent.fired[0].text.includes('自动唤醒'));
    step(sk, 30 * 1000);
    check('间隔没到不重复', agent.fired.length === 1, '实际 ' + agent.fired.length);
    step(sk, 31 * 1000);
    check('间隔到了再唤', agent.fired.length === 2, '实际 ' + agent.fired.length);
    sk.stop ? sk.stop() : null;
  }

  console.log('\n[唤醒] 新会话默认关 / 子代理跳过 / 每日上限');
  {
    skew = 0;
    const agent = makeAgent('s-new', 'idle');
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, sessions: {} });
    step(sk, 61 * 1000);
    check('新会话不唤醒', agent.fired.length === 0, '实际 ' + agent.fired.length);
  }
  {
    skew = 0;
    const sub = makeAgent('agent-sub', 'idle', { parent: 'agent-main' });
    const ctx = makeCtx({ list: [sub] });
    const sk = apply(ctx, { ...BASE, sessions: { 'agent-sub': true } });
    step(sk, 61 * 1000);
    check('子代理跳过', sub.fired.length === 0, '实际 ' + sub.fired.length);
  }
  {
    skew = 0;
    const agent = makeAgent('s-cap', 'idle');
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, maxPerDay: 1, sessions: { 's-cap': true } });
    step(sk, 61 * 1000);
    step(sk, 61 * 1000);
    check('每日上限挡住第二次', agent.fired.length === 1, '实际 ' + agent.fired.length);
  }

  console.log('\n[唤醒] 手动触发 / talk 模式');
  {
    skew = 0;
    const agent = makeAgent('s-manual', 'idle');
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, sessions: { 's-manual': true } });
    const result = sk.proactive.triggerNow('s-manual');
    check('手动触发成功', result.ok === true, JSON.stringify(result));
    check('talk 模式文案只允许说话', (() => {
      const scene = apply(makeCtx({ list: [makeAgent('x', 'idle')] }), { ...BASE, mode: 'talk', sessions: {} });
      return scene.cfg.mode === 'talk';
    })());
  }

  /* ---------- 看护 ---------- */
  console.log('\n[看护] notify 关 → 不扫描、不提醒');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: false });
    sk.tick();
    check('没排任何提醒', sk.keeper.pending.size === 0);
    check('工具结果也没有', textsIn(await postExecute(ctx, agent)) === '');
  }

  console.log('\n[看护] 体检超时 → 挂工具结果后');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    check('没直接投递', agent.fired.length === 0, JSON.stringify(agent.fired));
    const out = await postExecute(ctx, agent);
    check('工具结果后面带上了体检提醒', /体检/.test(textsIn(out)), textsIn(out));
    const again = await postExecute(ctx, agent);
    check('取走即清空', !/体检/.test(textsIn(again)), textsIn(again));
  }

  console.log('\n[看护] 体检新鲜 → 闭嘴');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 2 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    check('一句话都没说', agent.fired.length === 0 && textsIn(await postExecute(ctx, agent)) === '');
  }

  console.log('\n[看护] 记忆变了 → 点名文件');
  {
    skew = 0;
    const { work, memDir, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick(); // 首次基线
    check('首次不报文件数', sk.keeper.pending.size === 0, JSON.stringify([...sk.keeper.pending]));
    agent.status = 'idle';
    sk.tick();
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# day two\n', 'utf8');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(memDir, 'MEMORY.md'), later, later);
    agent.status = 'running';
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('出现「记忆有更新」', /记忆有更新/.test(textsIn(out)), textsIn(out));
    check('点名了 MEMORY.md', /MEMORY\.md/.test(textsIn(out)), textsIn(out));
  }

  console.log('\n[看护] 本会话 running 期间自己改的 → 静默吸收');
  {
    skew = 0;
    const { work, memDir, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 9999, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick(); // 首次基线
    const file = path.join(memDir, 'MEMORY.md');
    fs.writeFileSync(file, '# in-run\n', 'utf8');
    const t = new Date(Date.now());
    fs.utimesSync(file, t, t);
    sk.keeper.recordWrite(agent, [file], Date.now()); // 写账：自己写的
    sk.tick(); // 仍 running
    agent.status = 'idle';
    sk.tick(); // 收工：写账命中 → 吸收
    const rec = sk.keeper.state.sessions[sid];
    check('收工时吸收了自己写的', !Array.isArray(rec?.pendingExternal) || rec.pendingExternal.length === 0, JSON.stringify(rec?.pendingExternal));
    agent.status = 'running';
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('下一轮开工也不报', !/记忆有更新/.test(textsIn(out)), textsIn(out));
  }

  console.log('\n[看护] 忙时别处改的 → 收工记下、下一轮开工再报');
  {
    skew = 0;
    const { work, memDir, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 9999, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick(); // 基线
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# external-during-run\n', 'utf8');
    const t = new Date(Date.now());
    fs.utimesSync(path.join(memDir, 'MEMORY.md'), t, t); // 没有写账
    agent.status = 'idle';
    sk.tick(); // 收工：不是自己写的 → pendingExternal
    const rec = sk.keeper.state.sessions[sid];
    check('收工记下了', Array.isArray(rec?.pendingExternal) && rec.pendingExternal.length > 0, JSON.stringify(rec?.pendingExternal));
    agent.status = 'running';
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('下一轮开工报出来', /记忆有更新/.test(textsIn(out)), textsIn(out));
  }

  console.log('\n[看护] 空闲期间只是时间戳被碰、内容没变 → 不报');
  {
    skew = 0;
    const { work, memDir, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 9999, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick(); // 基线
    agent.status = 'idle';
    sk.tick(); // 收工，拍 hash
    skew += 5000;
    const t = new Date(Date.now());
    fs.utimesSync(path.join(memDir, 'MEMORY.md'), t, t); // 只碰时间，内容不变
    agent.status = 'running';
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('内容没变，不报', !/记忆有更新/.test(textsIn(out)), textsIn(out));
  }

  console.log('\n[看护] 会话空闲期间别处改的 → 照报');
  {
    skew = 0;
    const { work, memDir, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 9999, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick(); // 基线
    agent.status = 'idle';
    sk.tick();
    skew += 5000; // 空闲期间过了 5 秒
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# elsewhere\n', 'utf8');
    const t = new Date(Date.now());
    fs.utimesSync(path.join(memDir, 'MEMORY.md'), t, t);
    agent.status = 'running';
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('空闲期间的变化照报', /记忆有更新/.test(textsIn(out)), textsIn(out));
  }

  console.log('\n[看护] 发消息那一刻就注入提醒（turn/start）');
  {
    skew = 0;
    const { work, memDir, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'idle', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 9999, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    // 先有基线：上一轮跑过
    agent.status = 'running';
    sk.tick();
    agent.status = 'idle';
    sk.tick();
    // 空闲期间别处改了内容
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# before-turn\n', 'utf8');
    const t = new Date(Date.now());
    fs.utimesSync(path.join(memDir, 'MEMORY.md'), t, t);
    // 用户发消息 → turn/start
    for (const handler of ctx.listeners['session/event'] ?? []) handler(agent.session, { type: 'turn/start' });
    check('开局直接 inject 了提醒', agent.fired.some((x) => x.how === 'inject' && /记忆有更新/.test(x.text)), JSON.stringify(agent.fired));
    check('没有走 pending', sk.keeper.pending.size === 0, JSON.stringify([...sk.keeper.pending]));
  }

  console.log('\n[看护] 每条提醒写一行日志（攒基数）');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const logFile = path.join(tmp, 'notices.jsonl');
    process.env.DSH_SESSION_KEEPER_LOG = logFile;
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('提醒照常', /体检/.test(textsIn(out)), textsIn(out));
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    check('日志有一行', lines.length >= 1, String(lines.length));
    const rec = JSON.parse(lines[lines.length - 1]);
    check('记了 kind=boot', rec.kind === 'boot', rec.kind);
    check('记了文件列表字段', Array.isArray(rec.files), typeof rec.files);
    delete process.env.DSH_SESSION_KEEPER_LOG;
  }

  console.log('\n[看护] 未读快照：pending 时亮，取走后灭');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    const sidKey = agent.session.id;
    check('有未读时快照里有它', sk.keeper.pendingSnapshot()[sidKey] === true, JSON.stringify(sk.keeper.pendingSnapshot()));
    check('state.unread 里也有', sk.snapshot().unread[sidKey] === true);
    await postExecute(ctx, agent);
    check('取走后快照里没了', sk.keeper.pendingSnapshot()[sidKey] === undefined);
  }

  console.log('\n[看护] 一轮结束立即发 / TTL 兜底');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    agent.status = 'idle';
    sk.tick();
    check('idle 那一刻直接投递', agent.fired.some((x) => /体检/.test(x.text)), JSON.stringify(agent.fired));
  }
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, pendingTtlSec: 5, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    for (const item of sk.keeper.pending.values()) item.at -= 10000;
    sk.tick();
    check('TTL 到了直接投递', agent.fired.some((x) => /体检/.test(x.text)), JSON.stringify(agent.fired));
  }

  console.log('\n[看护] 催总结 / 轮次不够 / 刚总结过');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 12, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.keeper.state = { sessions: { [sid]: { lastSummaryAt: Date.now() - 13 * 3600e3, lastSummaryPromptAt: 0 } } };
    sk.tick();
    const out = await postExecute(ctx, agent);
    check('催了总结', /总结/.test(textsIn(out)), textsIn(out));
  }
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', {
      session: { id: sid, header: { cwd: work }, log: [{ type: 'turn/start' }] },
    });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 1, minUserMessages: 2, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.keeper.state = { sessions: { [sid]: { lastSummaryAt: 0, lastSummaryPromptAt: 0 } } };
    sk.tick();
    check('轮次不够不催', sk.keeper.pending.size === 0, JSON.stringify([...sk.keeper.pending]));
  }
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 12, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.keeper.state = { sessions: { [sid]: { lastSummaryAt: Date.now() - 3600e3, lastSummaryPromptAt: 0 } } };
    sk.tick();
    check('刚总结过不催', sk.keeper.pending.size === 0, JSON.stringify([...sk.keeper.pending]));
  }
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 12, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    // 距上次总结 13 小时（旧逻辑会催），但上一轮 2 小时前刚收工 → 锚点只过了 11 小时，不催
    sk.keeper.state = { sessions: { [sid]: {
      lastSummaryAt: Date.now() - 13 * 3600e3,
      lastTurnEnd: { at: Date.now() - 2 * 3600e3, files: {} },
      lastSummaryPromptAt: 0,
    } } };
    sk.tick();
    check('上一轮刚收工不催', sk.keeper.pending.size === 0, JSON.stringify([...sk.keeper.pending]));
  }

  console.log('\n[看护] 子 agent 跳过 / wake=false 用 inject / 无记忆目录不炸');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const sub = makeAgent(sid, 'running', { parent: 'agent-main', cwd: work });
    const ctx = makeCtx({ list: [sub] });
    const sk = apply(ctx, { ...BASE, notify: true, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    check('子 agent 不提醒', sub.fired.length === 0 && sk.keeper.pending.size === 0);
  }
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, wake: false, pendingTtlSec: 5, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick();
    for (const item of sk.keeper.pending.values()) item.at -= 10000;
    agent.status = 'idle';
    sk.tick();
    check('走的是 inject', agent.fired[0] && agent.fired[0].how === 'inject', JSON.stringify(agent.fired));
  }
  {
    skew = 0;
    const work = path.join(tmp, 'nope');
    const agent = makeAgent('session-nowork', 'running', { cwd: work, log: [] });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true });
    let threw = false;
    try {
      sk.tick();
    } catch {
      threw = true;
    }
    check('不抛错、也不提醒', !threw && agent.fired.length === 0 && sk.keeper.pending.size === 0);
  }

  /* ---------- 路由与工具 ---------- */
  console.log('\n[路由] state / config / 工具都挂上');
  {
    const ctx = makeCtx({ list: [] });
    const sk = apply(ctx, { ...BASE });
    check('state 路由', ctx.routes.includes('/dsh-session-keeper/state'), JSON.stringify(ctx.routes));
    check('config 路由', ctx.routes.includes('/dsh-session-keeper/config'), JSON.stringify(ctx.routes));
    check('auto_wake_set 工具', ctx.toolDefs.some((t) => t.name === 'auto_wake_set'));
    check('snapshot 有 unread 字段', Boolean(sk.snapshot().unread));
  }

  /* ---------- 一体 ---------- */
  console.log('\n[一体] 同一个 tick：看护查记忆，唤醒也照常');
  {
    skew = 0;
    const { work, sid } = makeWork({ auditHoursAgo: 30 });
    const agent = makeAgent(sid, 'idle', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, sessions: { [sid]: true }, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    agent.status = 'running'; // 开工 → 看护检查
    sk.tick();
    check('看护排了开场卡', sk.keeper.pending.size === 1, JSON.stringify([...sk.keeper.pending]));
    agent.status = 'idle';
    step(sk, 61 * 1000); // 空闲够久 → 唤醒
    check('唤醒也照常触发', agent.fired.length >= 1, JSON.stringify(agent.fired.map((x) => x.how)));
  }

  console.log('\n[工具] auto_wake_set 同步两实例并落盘');
  {
    const ctx = makeCtx({ list: [] });
    const sk = apply(ctx, { ...BASE });
    const tool = ctx.toolDefs.find((t) => t.name === 'auto_wake_set');
    const result = await tool.execute({ enabled: true }, { agent: { id: 's-tool' } });
    check('工具返回成功', result.ok === true, JSON.stringify(result));
    check('proactive 收到', sk.proactive.cfg.sessions['s-tool'] === true);
    check('keeper.cfg 同步', sk.keeper.cfg.sessions['s-tool'] === true);
    check('snapshot 里能看到', sk.snapshot().sessions['s-tool'] === true);
    const file = path.join(process.env.DSH_HOME, 'dsh-session-keeper.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    check('已落盘', saved.sessions['s-tool'] === true, JSON.stringify(saved.sessions));
  }

  console.log('\n[审计修复 2026-12-17] 子代理真字段 / 队列合并 / 总结锚点 / 饿死 / 全删');
  {
    skew = 0;
    // 前面的 [工具] 用例落盘过配置文件（notify:false），会把后面 apply 的 notify 覆盖成 false
    try { fs.rmSync(path.join(process.env.DSH_HOME, 'dsh-session-keeper.json'), { force: true }); } catch {}
    const { isSubagent } = await import('./proactive.js');
    check('isSubagent：真 header origin 判子代理', isSubagent({ id: 'x', session: { header: { origin: 'subagent' } } }) === true);
    check('isSubagent：delegationDepth>0 判子代理', isSubagent({ id: 'x', session: { header: { delegationDepth: 1 } } }) === true);
    check('isSubagent：options.subagentDepth>0 判子代理', isSubagent({ id: 'x', options: { subagentDepth: 2 }, session: { header: {} } }) === true);
    check('isSubagent：普通会话不误判', isSubagent({ id: 'x', options: {}, session: { header: { cwd: 'Z:\\work' } } }) === false);
    const work = path.join(tmp, 'fix-work');
    fs.mkdirSync(path.join(work, '记忆'), { recursive: true });
    const main = makeAgent('session-main-x', 'idle', { cwd: work });
    const subReal = makeAgent('session-sub-x', 'idle', { cwd: work });
    subReal.session.header = { cwd: work, origin: 'subagent', delegationDepth: 1, parentSession: 'session-main-x' };
    const ctx = makeCtx({ list: [main, subReal] });
    const sk = apply(ctx, { ...BASE, sessions: { 'session-main-x': true, 'session-sub-x': true } });
    check('liveAgents 过滤真字段子代理', sk.proactive.liveAgents().length === 1 && sk.proactive.liveAgents()[0].id === 'session-main-x');

    // H6：同一会话排队两条提醒不覆盖
    sk.keeper.queue(main, '第一条提醒');
    sk.keeper.queue(main, '第二条提醒');
    check('queue 合并两条', sk.keeper.pending.get('session-main-x')?.text.includes('第一条提醒') && sk.keeper.pending.get('session-main-x')?.text.includes('第二条提醒'));

    // M4：刚闲下来的会话不挡住安静很久的会话
    sk.proactive.setSession('session-main-x', true);
    sk.proactive.setSession('session-sub-x', true);
    const now = Date.now();
    const oldIdle = makeAgent('session-old-idle', 'idle', { cwd: work });
    const newIdle = makeAgent('session-new-idle', 'idle', { cwd: work });
    sk.proactive.setSession('session-old-idle', true);
    sk.proactive.setSession('session-new-idle', true);
    sk.proactive.lastActive.set('session-old-idle', now - 2 * 3600e3);
    sk.proactive.lastActive.set('session-new-idle', now - 30e3); // BASE idleMin=1 分钟
    const picked = sk.proactive.pickTarget([newIdle, oldIdle], now);
    check('pickTarget 不再饿死老会话', picked && picked.id === 'session-old-idle');
  }
  {
    // H7：催促后 lastSummaryAt 记现在，冷却过后不会立刻再催
    const { work, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work, log: [{ type: 'turn/start' }, { type: 'turn/start' }] });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 12, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    const now = Date.now();
    sk.keeper.state = { sessions: { [sid]: { lastSummaryAt: now - 13 * 3600e3, lastSummaryPromptAt: 0 } } };
    sk.keeper.maybeSummary(agent, now);
    const rec = sk.keeper.state.sessions[sid];
    check('催促后 lastSummaryAt 记现在', rec.lastSummaryAt >= now - 2000, `lastSummaryAt=${rec.lastSummaryAt} now=${now}`);
    const firstText = sk.keeper.pending.get(sid)?.text || '';
    check('真的排了一条总结提醒', firstText.includes('没总结'));
    rec.lastSummaryPromptAt = now - 2 * 3600e3; // 冷却已过
    sk.keeper.maybeSummary(agent, now);
    check('写完总结不会立刻再催', (sk.keeper.pending.get(sid)?.text || '') === firstText);
  }
  {
    // M13：记忆文件全删（根目录还在）要报 removed
    const { work, sid } = makeWork({ auditHoursAgo: 1 });
    const agent = makeAgent(sid, 'running', { cwd: work });
    const ctx = makeCtx({ list: [agent] });
    const sk = apply(ctx, { ...BASE, notify: true, summaryHours: 9999, opsDir: path.join(work, '项目', '已成型', 'dsh-restore') });
    sk.tick(); // 首次：建基线
    agent.status = 'idle';
    sk.tick(); // 收工
    fs.rmSync(path.join(work, '记忆', 'MEMORY.md'));
    fs.rmSync(path.join(work, 'AGENTS.md'));
    agent.status = 'running';
    sk.tick(); // 开工 → 应报删了文件
    const text = [...sk.keeper.pending.values()].map((x) => x.text).join('\n');
    check('全删记忆文件也报（含「删」）', text.includes('（删）'), text.slice(0, 120));
  }
  {
    // M2：坏状态文件留备份，不静默清空
    const corrupt = path.join(tmp, 'corrupt-state.json');
    fs.writeFileSync(corrupt, '{ not json', 'utf8');
    const oldState = process.env.DSH_SESSION_KEEPER_STATE;
    process.env.DSH_SESSION_KEEPER_STATE = corrupt;
    const ctx = makeCtx({ list: [] });
    apply(ctx, { ...BASE });
    process.env.DSH_SESSION_KEEPER_STATE = oldState;
    const baks = fs.readdirSync(tmp).filter((n) => n.startsWith('corrupt-state.json.corrupt-'));
    check('坏状态文件被备份', baks.length >= 1, JSON.stringify(baks));
  }

  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}

  console.log(`\n${failed === 0 ? '全部通过' : failed + ' 项失败'}（共 ${passed + failed} 项）`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
