// qqarchive.js — 2026-12-23（2.5.0）QQ 公开根自动封存（选配，默认关）
// 扫 QQ 公开活的会话根：满 afterHours、SUMMARY 有效（手写或带 autoSource 的草稿）、不在白名单、当前无活 agent 持有 → rename 进 <archiveDir>/<原根名>/；空占位/没写的不搬。
// 纯本机文件动作；不发 QQ、不调模型。发布版默认 enabled:false，archiveDir/liveRoot 由配置给。
import fs from 'node:fs';
import path from 'node:path';
import { readSummaryFile } from './digest.js';

export const QQARCHIVE_DEFAULTS = { enabled: false, afterHours: 72, archiveDir: '', liveRoot: '', whitelist: [], indexScript: '' };

export function normalizeQQArchive(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const n = Number(r.afterHours);
  return {
    enabled: r.enabled === true,
    afterHours: Number.isFinite(n) && n >= 1 ? n : 72,
    archiveDir: typeof r.archiveDir === 'string' ? r.archiveDir.trim() : '',
    liveRoot: typeof r.liveRoot === 'string' ? r.liveRoot.trim() : '',
    whitelist: Array.isArray(r.whitelist) ? r.whitelist.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [],
    indexScript: typeof r.indexScript === 'string' ? r.indexScript.trim() : '',
  };
}

/** 返回 { moved:[dirName], fresh, pendingSummary:[], whitelisted:[], live:[], failed:[] } */
export function archiveOldQQSessions({ liveRoot, archiveDir, afterHours = 72, whitelist = [], liveIds = [], now = Date.now(), dryRun = false }) {
  const res = { moved: [], fresh: 0, pendingSummary: [], whitelisted: 0, live: 0, failed: [] };
  if (!liveRoot || !archiveDir || !fs.existsSync(liveRoot)) return res;
  const archRoot = path.join(archiveDir, path.basename(liveRoot));
  const minAge = Math.max(1, Number(afterHours) || 72) * 3600e3;
  let names = [];
  try { names = fs.readdirSync(liveRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return res }
  for (const name of names) {
    const dir = path.join(liveRoot, name);
    const sf = path.join(dir, 'session.v4.jsonl.zstd');
    if (!fs.existsSync(sf)) continue;
    if (whitelist.some((w) => name.includes(w))) { res.whitelisted++; continue; }
    if (liveIds.includes(name)) { res.live++; continue; }
    let mtime = 0;
    try { mtime = fs.statSync(sf).mtimeMs } catch { continue }
    if (now - mtime < minAge) { res.fresh++; continue }
    const sum = readSummaryFile(dir);
    if (!sum.ok) { res.pendingSummary.push(name); continue }
    const dst = path.join(archRoot, name);
    if (fs.existsSync(dst)) continue;
    if (dryRun) { res.moved.push(name); continue }
    try { fs.mkdirSync(archRoot, { recursive: true }); fs.renameSync(dir, dst); res.moved.push(name) } catch (e) { res.failed.push({ name, error: String(e?.message || e).slice(0, 160) }) }
  }
  return res;
}
