// digest.test.mjs — keeper digest 选配的纯逻辑单测（node --test）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DigestWatcher, normalizeDigest, cleanUserText, readSummaryFile, DIGEST_DEFAULTS } from './digest.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-digest-'));
const mk = (base, cfg, now) => new DigestWatcher(() => ({ digest: cfg }), { home: base, base: path.join(base, 'session-digest'), now: () => now });

test('normalizeDigest：默认关、afterHours 兜底 12', () => {
  assert.deepEqual(normalizeDigest(undefined), { ...DIGEST_DEFAULTS });
  assert.equal(normalizeDigest({}).enabled, false);
  assert.equal(normalizeDigest({ enabled: 'true' }).enabled, false);
  assert.equal(normalizeDigest({ enabled: true, afterHours: 0 }).afterHours, 12);
  assert.equal(normalizeDigest({ enabled: true, afterHours: 6 }).afterHours, 6);
});

test('cleanUserText：过滤 todo/看护提醒与 DVR 头', () => {
  assert.equal(cleanUserText('【todo 检查】这一轮已经连续执行了 6 次工具调用'), '');
  assert.equal(cleanUserText('[DVR image-history format: stable-v2]'), '');
  assert.equal(cleanUserText('帮我看一下这个'), '帮我看一下这个');
});

test('关闭时不抓包；开启后非主根会话 turn/end 落 spool，主工作区不落', () => {
  const home = tmp();
  const now = Date.now();
  const main = { id: 'session-main', header: { cwd: 'D:\\work', delegationDepth: 0 } };
  const qq = { id: 'session-qq', header: { cwd: 'Z:\\dsh-home\\qq-public-workspace', delegationDepth: 0 } };
  const u = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '看一下任务咋样了' }] } };
  const a = { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '我翻了一圈，没找到。' }] } } };
  const end = { type: 'turn/end', data: {} };
  const off = mk(home, { enabled: false }, now);
  for (const e of [u, a, end]) off.onEvent(qq, e);
  assert.equal(fs.existsSync(path.join(home, 'session-digest', 'spool')), false);
  const w = mk(home, { enabled: true, mainWorkspace: 'D:\\work' }, now);
  for (const e of [u, a, end]) w.onEvent(qq, e);
  for (const e of [u, a, end]) w.onEvent(main, e);
  const spool = path.join(home, 'session-digest', 'spool');
  assert.equal(fs.readdirSync(spool).join(','), 'session-qq.jsonl');
  const rec = JSON.parse(fs.readFileSync(path.join(spool, 'session-qq.jsonl'), 'utf8').trim());
  assert.deepEqual(rec.user, ['看一下任务咋样了']);
  assert.equal(rec.assistant, '我翻了一圈，没找到。');
});

test('subagent（delegationDepth>0）不抓', () => {
  const home = tmp(); const now = Date.now();
  const w = mk(home, { enabled: true }, now);
  const sub = { id: 'session-sub', header: { cwd: 'D:\\work\\some', delegationDepth: 1 } };
  w.onEvent(sub, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } });
  w.onEvent(sub, { type: 'turn/end', data: {} });
  assert.equal(fs.existsSync(path.join(home, 'session-digest', 'spool', 'session-sub.jsonl')), false);
});

test('readSummaryFile：手写 ok；auto 带 autoSource ok；空占位不算', async () => {
  const d = tmp(); const name = path.basename(d);
  const crypto = await import('node:crypto');
  const cs = (t) => crypto.createHash('sha256').update(name + '|' + t).digest('hex').slice(0, 8);
  fs.writeFileSync(path.join(d, 'SUMMARY.md'), `# 手写标题\nchecksum: ${cs('手写标题')}\nhandwritten: yes\nsummarizedAt: 2026-12-23T00:00:00.000Z\nsession: ${name}\n\n## 总结\n\n正文\n`);
  assert.equal(readSummaryFile(d).kind, 'handwritten');
  fs.writeFileSync(path.join(d, 'SUMMARY.md'), `# 自动稿\nchecksum: ${cs('自动稿')}\nhandwritten: no\nautoSource: backfill-20261223\nsummarizedAt: 2026-12-23T00:00:00.000Z\nsession: ${name}\n\n## 总结\n\n有内容\n`);
  assert.equal(readSummaryFile(d).kind, 'draft');
  fs.writeFileSync(path.join(d, 'SUMMARY.md'), `# 占位\nchecksum: ${cs('占位')}\nhandwritten: no\nsummarizedAt: 2026-12-23T00:00:00.000Z\nsession: ${name}\n\n## 总结\n\n（自动补的命名 —— 归档时兜底生成，总结没手写）\n`);
  assert.equal(readSummaryFile(d).ok, false);
});

test('每日首次巡检：spool 有新回合且 ≥12h 没总结 → 入队；同一天不重复检查', () => {
  const home = tmp(); const now = Date.now();
  fs.mkdirSync(path.join(home, 'session-digest', 'spool'), { recursive: true });
  fs.writeFileSync(path.join(home, 'session-digest', 'spool', 'session-old.jsonl'), JSON.stringify({ sessionId: 'session-old', cwd: 'Z:\\x', ts: now - 13 * 3600e3, user: ['问题'], assistant: '回答' }) + '\n');
  const w = mk(home, { enabled: true, afterHours: 12 }, now);
  const q1 = w.dailyCheck();
  assert.equal(q1.added, 1);
  const q = JSON.parse(fs.readFileSync(path.join(home, 'session-digest', 'digest-queue.json'), 'utf8'));
  assert.equal(q.items[0].sessionId, 'session-old');
  assert.equal(q.items[0].summaryKind, 'none');
  assert.equal(w.dailyCheck(), null); // 同一天第二次 → null
  // 刚写 1 小时的新 spool 不入队
  fs.writeFileSync(path.join(home, 'session-digest', 'spool', 'session-new.jsonl'), JSON.stringify({ sessionId: 'session-new', cwd: 'Z:\\x', ts: now - 3600e3, user: ['q'], assistant: 'a' }) + '\n');
  const w2 = new DigestWatcher(() => ({ digest: { enabled: true, afterHours: 12 } }), { home, base: path.join(home, 'session-digest'), now: () => now + 86400e3 });
  const r = w2.dailyCheck();
  assert.equal(r.added, 1); // 到第二天：session-new 已过 12h → 入队；session-old 已入过队不重复
  const q2 = JSON.parse(fs.readFileSync(path.join(home, 'session-digest', 'digest-queue.json'), 'utf8'));
  assert.deepEqual(q2.items.map((x) => x.sessionId).sort(), ['session-new', 'session-old']);
});

test('2.5.1：摘要 worker 的 cwd 不抓包也不入队；excludeCwds 显式排除同样生效', () => {
  const home = tmp(); const now = Date.now();
  const wdir = 'D:\\work\\临时\\backfill\\work';
  const cfgDir = path.join(home, 'session-digest');
  fs.mkdirSync(cfgDir, { recursive: true });
  // digest 插件的 config.json 里写着 worker 的 cwd —— keeper 自动读取并排除
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ cwd: wdir }), 'utf8');
  const w = mk(home, { enabled: true, mainWorkspace: 'D:\\work' }, now);
  const worker = { id: 'session-worker', header: { cwd: wdir, delegationDepth: 0 } };
  const other = { id: 'session-other', header: { cwd: 'D:\\work\\其他会话', delegationDepth: 0 } };
  const u = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '读素材写 JSON' }] } };
  const a = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'DONE' }] } } };
  const end = { type: 'turn/end', data: {} };
  for (const e of [u, a, end]) w.onEvent(worker, e);
  for (const e of [u, a, end]) w.onEvent(other, e);
  const spool = path.join(cfgDir, 'spool');
  assert.equal(fs.existsSync(path.join(spool, 'session-worker.jsonl')), false);
  assert.equal(fs.existsSync(path.join(spool, 'session-other.jsonl')), true);
  // 历史残留的 worker spool（cwd 是 worker 目录）巡检时也不入队；别的照常入队
  fs.writeFileSync(path.join(spool, 'session-oldworker.jsonl'), JSON.stringify({ sessionId: 'session-oldworker', cwd: wdir, ts: now - 13 * 3600e3, user: ['x'], assistant: 'DONE' }) + '\n', 'utf8');
  fs.writeFileSync(path.join(spool, 'session-other.jsonl'), JSON.stringify({ sessionId: 'session-other', cwd: 'D:\\work\\其他会话', ts: now - 13 * 3600e3, user: ['x'], assistant: '回答' }) + '\n', 'utf8');
  const r = w.dailyCheck();
  assert.equal(r.added, 1);
  const q = JSON.parse(fs.readFileSync(path.join(cfgDir, 'digest-queue.json'), 'utf8'));
  assert.deepEqual(q.items.map((x) => x.sessionId), ['session-other']);
  // 显式配置 excludeCwds 也能排除（给别的机器 / 别的 worker 目录留口子）
  const w2 = mk(home, { enabled: true, excludeCwds: ['E:\\another-worker'] }, now);
  const x = { id: 'session-xx', header: { cwd: 'E:\\another-worker', delegationDepth: 0 } };
  for (const e of [u, a, end]) w2.onEvent(x, e);
  assert.equal(fs.existsSync(path.join(spool, 'session-xx.jsonl')), false);
  assert.deepEqual(normalizeDigest({ excludeCwds: [' E:\\a ', '', 3] }).excludeCwds, ['E:\\a']);
});
