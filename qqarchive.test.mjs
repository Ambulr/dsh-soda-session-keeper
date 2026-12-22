import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeQQArchive, archiveOldQQSessions, QQARCHIVE_DEFAULTS } from './qqarchive.js';

function mkSession(root, name, { ageH = 100, summary = 'valid-auto', hand = true } = {}) {
  const d = path.join(root, name); fs.mkdirSync(d, { recursive: true });
  const sf = path.join(d, 'session.v4.jsonl.zstd'); fs.writeFileSync(sf, 'x');
  const t = new Date(Date.now() - ageH * 3600e3); fs.utimesSync(sf, t, t);
  if (summary !== 'none') {
    const title = '测试会话 ' + name.slice(-4);
    const cs = crypto.createHash('sha256').update(name + '|' + title).digest('hex').slice(0, 8);
    const lines = ['# ' + title, 'checksum: ' + cs, 'handwritten: ' + (hand ? 'yes' : 'no'), 'session: ' + name];
    if (hand) lines.push('summarizedAt: ' + new Date().toISOString());
    if (!hand) lines.push('summarizedAt: ' + new Date().toISOString());
    if (summary === 'valid-auto') lines.push('autoSource: backfill-20261223');
    lines.push('', '## 总结', '', summary === 'placeholder' ? '（自动补的命名 —— 归档时兜底生成）' : '正文内容', '');
    fs.writeFileSync(path.join(d, 'SUMMARY.md'), lines.join('\n'), 'utf8');
  }
  return d;
}

test('normalizeQQArchive：默认关、afterHours 兜底 72、白名单过滤', () => {
  assert.deepEqual(normalizeQQArchive(undefined), { ...QQARCHIVE_DEFAULTS });
  assert.equal(normalizeQQArchive({ enabled: 'yes' }).enabled, false);
  assert.equal(normalizeQQArchive({ enabled: true, afterHours: 0 }).afterHours, 72);
  assert.deepEqual(normalizeQQArchive({ whitelist: ['6ce6fa27', ' ', 3] }).whitelist, ['6ce6fa27']);
});

test('archiveOldQQSessions：满期+有效总结才搬；白名单/未到期/无总结/活 agent 都不搬', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qqarch-'));
  const live = path.join(base, 'sessions', '--qq--'); fs.mkdirSync(live, { recursive: true });
  const arch = path.join(base, 'archive');
  mkSession(live, 'session-1111aaaa-old-auto', { ageH: 100, summary: 'valid-auto', hand: false });
  mkSession(live, 'session-2222bbbb-old-hand', { ageH: 100, summary: 'valid-hand', hand: true });
  mkSession(live, 'session-6ce6fa27-white', { ageH: 100 });
  mkSession(live, 'session-3333cccc-fresh', { ageH: 10 });
  mkSession(live, 'session-4444dddd-none', { ageH: 100, summary: 'none' });
  mkSession(live, 'session-5555eeee-placeholder', { ageH: 100, summary: 'placeholder', hand: false });
  mkSession(live, 'session-6666ffff-live', { ageH: 100 });
  const r = archiveOldQQSessions({ liveRoot: live, archiveDir: arch, whitelist: ['6ce6fa27'], liveIds: ['session-6666ffff-live'] });
  assert.deepEqual(r.moved.sort(), ['session-1111aaaa-old-auto', 'session-2222bbbb-old-hand']);
  assert.equal(r.whitelisted >= 1, true);
  assert.equal(r.fresh, 1);
  assert.equal(r.live, 1);
  assert.equal(r.pendingSummary.length, 2);
  const dst = path.join(arch, '--qq--');
  assert.deepEqual(fs.readdirSync(dst).sort(), ['session-1111aaaa-old-auto', 'session-2222bbbb-old-hand']);
  assert.equal(fs.existsSync(path.join(live, 'session-6ce6fa27-white')), true);
});
