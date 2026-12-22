// Client 半：工具行里的唤醒开关 + 会话栏状态点 + 设置页 / 插件详情页的配置面板。
//
// ⚠️ id 必须等于 package.json 的 name（DSH 0.2.2 起严格校验）。
//
// 数据走 DSH 自己的 webServer 路由（Host 半注册）：
//   GET  /dsh-session-keeper/state   运行态快照（会话开关、未读提醒、今日次数、下次判定）
//   GET  /dsh-session-keeper/config  当前配置 + 默认值
//   POST /dsh-session-keeper/config  { action:'session', sessionId, value }
//                                    { action:'trigger', sessionId? }
//                                    { action:'reset' } | { patch }
//
// 会话栏可能同时渲染几十行，每行各开一个 3 秒轮询会把网关打满，
// 所以状态走模块级共享 store：一份轮询，所有订阅者共用。
window.__ModuleLoader__.load({
  id: '@local/dsh-session-keeper',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const BASE = '/dsh-session-keeper';
    const LS_CHIP = 'dsk.chip';
    const POLL_MS = 3000;

    const CSS = [
      /* 工具行里的胶囊：关 = 空心圈 + 灰字；开 = 品牌色淡底 + 实心点 + 品牌色字。 */
      '.dsk-chip{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 9px;border-radius:12px;',
      'border:1px solid var(--dsw-alias-border-l1);background:transparent;',
      'color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1;cursor:pointer;white-space:nowrap;',
      'font-family:inherit;transition:background .12s ease,border-color .12s ease,color .12s ease;}',
      '.dsk-chip:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);}',
      '.dsk-chip.on{background:var(--dsw-alias-bg-layer-2);',
      'background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,transparent);',
      'border-color:var(--dsw-alias-brand-primary);',
      'border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 60%,transparent);',
      'color:var(--dsw-alias-brand-primary);font-weight:600;}',
      '.dsk-chip.on:hover{color:var(--dsw-alias-brand-primary);',
      'background:color-mix(in srgb,var(--dsw-alias-brand-primary) 24%,transparent);}',
      '.dsk-chip.busy{opacity:.6;cursor:default;}',
      '.dsk-chip:disabled{cursor:default;opacity:.55;}',
      /* 空心圈 / 实心点 */
      '.dsk-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto;box-sizing:border-box;',
      'background:transparent;border:1.5px solid currentColor;}',
      '.dsk-chip.on .dsk-dot{background:var(--dsw-alias-brand-primary);border-color:transparent;',
      'box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,transparent);}',
      /* 会话栏行尾：实心点 = 唤醒开着；空心环 = 有未读提醒 */
      '.dsk-row-dot{display:inline-block;width:5px;height:5px;border-radius:50%;margin-left:4px;',
      'vertical-align:middle;background:var(--dsw-alias-brand-primary);flex:0 0 auto;}',
      '.dsk-row-ring{display:inline-block;width:6px;height:6px;border-radius:50%;margin-left:4px;',
      'vertical-align:middle;background:transparent;border:1.5px solid #d08b1e;box-sizing:border-box;flex:0 0 auto;}',
      /* 设置面板 */
      '.dsk-set{max-width:760px;color:var(--dsw-alias-label-primary);font-size:13px;}',
      '.dsk-set h3{margin:0 0 4px;font-size:15px;font-weight:600;}',
      '.dsk-set h4{margin:16px 0 6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);}',
      '.dsk-set .lead{margin:0 0 14px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
      '.dsk-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);',
      'padding:4px 14px;margin:0 0 14px;}',
      '.dsk-row{display:flex;align-items:center;gap:16px;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1);}',
      '.dsk-row:first-child{border-top:none;}',
      '.dsk-label{flex:1 1 auto;min-width:0;line-height:1.5;}',
      '.dsk-hint{margin-top:2px;font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5;}',
      '.dsk-ctl{flex:0 0 auto;display:flex;align-items:center;gap:6px;}',
      '.dsk-num{width:88px;padding:4px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);',
      'background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12px;',
      'font-variant-numeric:tabular-nums;text-align:right;outline:none;}',
      '.dsk-num:focus{border-color:var(--dsw-alias-border-l2);}',
      '.dsk-unit{font-size:11px;color:var(--dsw-alias-label-secondary);width:44px;}',
      '.dsk-check{width:16px;height:16px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-label-primary);',
      'flex:0 0 auto;vertical-align:middle;}',
      '.dsk-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;}',
      '.dsk-seg button{border:none;background:transparent;color:var(--dsw-alias-label-secondary);',
      'font-size:12px;padding:5px 12px;cursor:pointer;font-family:inherit;}',
      '.dsk-seg button:hover{color:var(--dsw-alias-label-primary);}',
      '.dsk-seg button.sel{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600;}',
      '.dsk-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.dsk-btn{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 16px;font-size:12px;',
      'background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-family:inherit;}',
      '.dsk-btn:hover{border-color:var(--dsw-alias-border-l2);}',
      '.dsk-btn.primary{border-color:var(--dsw-alias-label-primary);font-weight:600;}',
      '.dsk-btn:disabled{opacity:.5;cursor:default;}',
      '.dsk-note{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.6;}',
      '.dsk-note.err{color:var(--dsw-alias-state-error-primary);}',
      '.dsk-note.ok{color:var(--dsw-alias-state-success-primary);}',
      '.dsk-status{margin-top:2px;font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.7;',
      'font-variant-numeric:tabular-nums;}',
      '.dsk-sess{font-size:12px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsk-sess-id{font-size:10px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,monospace;}',
      '.dsk-empty{font-size:11px;color:var(--dsw-alias-label-secondary);padding:8px 0;}',
    ].join('');

    async function getJson(path) {
      const res = await fetch(BASE + path, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }

    async function postJson(path, payload) {
      const res = await fetch(BASE + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.json();
    }

    /* ---------------- 共享状态 ---------------- */

    const store = (function () {
      let snapshot = null;
      const listeners = new Set();
      let started = false;
      let timer = null;
      let inFlight = false;

      const publish = function (data) {
        snapshot = data;
        for (const listener of Array.from(listeners)) {
          try { listener(); } catch {}
        }
      };

      const load = function () {
        if (inFlight) return;
        inFlight = true;
        getJson('/state')
          .then(publish)
          .catch(function (err) {
            try { console.warn('[会话看护] 读取 /dsh-session-keeper/state 失败：', err); } catch {}
          })
          .finally(function () {
            inFlight = false;
            // 2026-12-17：原来的 refresh() 会再起一条轮询链（每次 refresh 多一条）。
            // 现在同一时刻只允许一条链：timer 记下来，错过就换。
            if (started && listeners.size > 0) {
              if (timer) window.clearTimeout(timer);
              timer = window.setTimeout(load, POLL_MS);
            }
            else started = false;
          });
      };

      return {
        subscribe(listener) {
          listeners.add(listener);
          if (!started) {
            started = true;
            load();
          }
          return function () { listeners.delete(listener); };
        },
        get() { return snapshot; },
        apply(data) { if (data) publish(data); },
        refresh() {
          if (!started) { started = true; load(); return; }
          if (timer) { window.clearTimeout(timer); timer = null; }
          if (!inFlight) load();
        },
      };
    })();

    function useKeeper() {
      const [snap, setSnap] = React.useState(store.get());
      React.useEffect(function () {
        return store.subscribe(function () { setSnap(store.get()); });
      }, []);
      return snap;
    }

    function isSessionOn(state, sessionId) {
      if (!state || !sessionId) return false;
      return Boolean(state.sessions && state.sessions[sessionId] === true);
    }

    function hasUnread(state, sessionId) {
      if (!state || !sessionId) return false;
      return Boolean(state.unread && state.unread[sessionId] === true);
    }

    function sessionIdOf(props) {
      if (!props) return null;
      if (typeof props.sessionId === 'string' && props.sessionId) return props.sessionId;
      if (props.session && typeof props.session.id === 'string' && props.session.id) return props.session.id;
      return null;
    }

    function setSession(sessionId, value) {
      return postJson('/config', { action: 'session', sessionId, value });
    }

    // 2026-12-17：设置页草稿不包含 sessions —— 会话开关走独立的 action:'session'。
    // 原来 draft 带着整份 sessions 快照，期间在列表里切过开关再点「保存」会把旧值盖回去。
    function draftFrom(cfg) {
      const copy = Object.assign({}, cfg || {});
      delete copy.sessions;
      return copy;
    }

    /* ---------------- 设置面板 ---------------- */

    const WAKE_FIELDS = [
      {
        key: 'intervalMin', label: '触发间隔', unit: '分钟', min: 1, step: 5,
        hint: '两次自动唤醒之间的最小间隔。调小会更活跃，token 消耗也更高。',
      },
      {
        key: 'idleMin', label: '空闲门槛', unit: '分钟', min: 1, step: 1,
        hint: '会话需空闲满该时长才会触发，正在执行时不插话。',
      },
      {
        key: 'maxPerDay', label: '每日上限', unit: '次', min: 1, step: 1,
        hint: '所有会话合计的每日上限，达到后当天不再触发，次日零点重置。',
      },
      {
        key: 'tickSec', label: '检查间隔', unit: '秒', min: 5, step: 5,
        hint: '多久检查一次触发条件。只影响判定精度，不影响触发频率。',
      },
    ];

    const KEEP_FIELDS = [
      {
        key: 'summaryHours', label: '总结间隔', unit: '小时', min: 1, step: 1,
        hint: '距上次总结超过该时长，且这场会话有对话，才提醒去总结。',
      },
      {
        key: 'summaryCooldownMin', label: '催促冷却', unit: '分钟', min: 5, step: 5,
        hint: '两次总结催促之间的最小间隔。',
      },
      {
        key: 'minUserMessages', label: '最少轮次', unit: '轮', min: 1, step: 1,
        hint: '至少攒这么多轮对话才值得总结。',
      },
      {
        key: 'auditHours', label: '体检阈值', unit: '小时', min: 1, step: 1,
        hint: '开场自查卡：距上次体检超过该时长才提醒。',
      },
      {
        key: 'marketHours', label: '市场阈值', unit: '小时', min: 1, step: 1,
        hint: '开场自查卡：距上次市场检查超过该时长才提醒。',
      },
    ];

    function Check(props) {
      return h('input', {
        type: 'checkbox',
        className: 'dsk-check',
        checked: props.value === true,
        disabled: props.disabled === true,
        'aria-label': props.label || '',
        onChange: function (event) { props.onChange(event.target.checked); },
      });
    }

    function SettingsPanel() {
      const state = useKeeper();
      const [config, setConfig] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [triggerBusy, setTriggerBusy] = React.useState(false);
      const [showChip, setShowChip] = React.useState(function () {
        try { return window.localStorage.getItem(LS_CHIP) !== '0'; } catch { return true; }
      });

      const reload = React.useCallback(function () {
        getJson('/config')
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error('bad payload');
            setConfig(data.config);
            setError(null);
          })
          .catch(function (err) { setError(String((err && err.message) || err)); });
      }, []);

      React.useEffect(function () { reload(); }, [reload]);
      React.useEffect(function () {
        if (config && !draft) setDraft(draftFrom(config));
      }, [config, draft]);

      const persistShowChip = function (next) {
        setShowChip(next);
        try { window.localStorage.setItem(LS_CHIP, next ? '1' : '0'); } catch {}
        try { window.dispatchEvent(new Event('dsk-chip')); } catch {}
      };

      if (error) {
        return h('div', { className: 'dsk-set' },
          h('h3', null, '会话看护'),
          h('p', { className: 'dsk-note err' }, '读不到配置：' + error),
          h('button', { className: 'dsk-btn', type: 'button', onClick: reload }, '重试'));
      }
      if (!draft) {
        return h('div', { className: 'dsk-set' },
          h('h3', null, '会话看护'),
          h('p', { className: 'dsk-note' }, '读取配置中…'));
      }

      const setValue = function (key, value) {
        setDraft(function (prev) { const next = Object.assign({}, prev); next[key] = value; return next; });
        setNotice(null);
      };

      const save = function () {
        setBusy(true);
        postJson('/config', { patch: draft })
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            setDraft(draftFrom(data.config));
            store.apply(data.state);
            setNotice({ kind: 'ok', text: '已保存，立即生效。' });
          })
          .catch(function (err) {
            setNotice({ kind: 'err', text: '保存失败：' + String((err && err.message) || err) });
          })
          .finally(function () { setBusy(false); });
      };

      const reset = function () {
        setBusy(true);
        postJson('/config', { action: 'reset' })
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error('恢复失败');
            setDraft(draftFrom(data.config));
            store.refresh();
            setNotice({ kind: 'ok', text: '已恢复默认值（会话开关一并清空）。' });
          })
          .catch(function (err) {
            setNotice({ kind: 'err', text: '恢复失败：' + String((err && err.message) || err) });
          })
          .finally(function () { setBusy(false); });
      };

      const triggerNow = function () {
        setTriggerBusy(true);
        setNotice(null);
        postJson('/config', { action: 'trigger' })
          .then(function (data) {
            store.apply(data && data.state);
            if (data && data.ok === true) {
              setNotice({ kind: 'ok', text: '已触发一次，请在会话中查看。' });
            } else {
              setNotice({ kind: 'err', text: (data && data.error) || '触发失败' });
            }
          })
          .catch(function (err) {
            setNotice({ kind: 'err', text: '触发失败：' + String((err && err.message) || err) });
          })
          .finally(function () { setTriggerBusy(false); });
      };

      const toggleSession = function (sessionId, next) {
        setNotice(null);
        setSession(sessionId, next)
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            store.apply(data.state);
          })
          .catch(function (err) {
            setNotice({ kind: 'err', text: '会话开关保存失败：' + String((err && err.message) || err) });
          });
      };

      const numRows = function (fields) {
        return fields.map(function (field) {
          const value = draft[field.key];
          return h('div', { className: 'dsk-row', key: field.key },
            h('div', { className: 'dsk-label' },
              field.label,
              field.hint ? h('div', { className: 'dsk-hint' }, field.hint) : null),
            h('div', { className: 'dsk-ctl' },
              h('input', {
                className: 'dsk-num',
                type: 'number',
                value: value == null ? '' : value,
                min: field.min,
                step: field.step,
                onChange: function (event) {
                  const raw = event.target.value;
                  setValue(field.key, raw === '' ? 0 : Number(raw));
                },
              }),
              h('span', { className: 'dsk-unit' }, field.unit)));
        });
      };

      const modeSeg = h('div', { className: 'dsk-seg' },
        h('button', {
          type: 'button',
          className: draft.mode === 'talk' ? 'sel' : '',
          onClick: function () { setValue('mode', 'talk'); },
        }, '只说话'),
        h('button', {
          type: 'button',
          className: draft.mode === 'act' ? 'sel' : '',
          onClick: function () { setValue('mode', 'act'); },
        }, '可操作'));

      // 会话列表：在线的 + 已开启但没打开的
      const sessionRows = [];
      if (state) {
        const live = state.agents || [];
        for (const agent of live) {
          const on = isSessionOn(state, agent.id);
          const quiet = agent.quietMin == null ? '刚启动' : '已闲置 ' + agent.quietMin + ' 分钟';
          const status = (agent.status === 'idle' ? '空闲' : '执行中') + '，' + quiet;
          sessionRows.push(h('div', { className: 'dsk-row', key: 'live-' + agent.id },
            h('div', { className: 'dsk-label' },
              h('div', { className: 'dsk-sess' }, agent.title || '未命名会话'),
              h('div', { className: 'dsk-hint' },
                status + ' · ',
                h('span', { className: 'dsk-sess-id' }, String(agent.id).slice(0, 8)))),
            h('div', { className: 'dsk-ctl' },
              h(Check, {
                value: on,
                label: '会话开关',
                onChange: function (next) { toggleSession(agent.id, next); },
              }))));
        }
        const liveIds = new Set(live.map(function (agent) { return agent.id; }));
        for (const id of Object.keys(state.sessions || {})) {
          if (liveIds.has(id)) continue;
          sessionRows.push(h('div', { className: 'dsk-row', key: 'off-' + id },
            h('div', { className: 'dsk-label' },
              h('div', { className: 'dsk-sess' }, '未打开的会话'),
              h('div', { className: 'dsk-hint' }, '已开启，但当前不在线 · ',
                h('span', { className: 'dsk-sess-id' }, String(id).slice(0, 8)))),
            h('div', { className: 'dsk-ctl' },
              h(Check, {
                value: true,
                label: '会话开关',
                onChange: function (next) { toggleSession(id, next); },
              }))));
        }
      }

      const statusLines = [];
      if (state) {
        statusLines.push('今日已触发 ' + state.firedToday + ' 次（上限 ' + state.config.maxPerDay + ' 次）');
        if (state.nextInMin != null) {
          statusLines.push(state.nextInMin <= 0
            ? '下一次判定即将进行（还需有已开启的会话处于空闲状态）'
            : '下一次判定约 ' + state.nextInMin + ' 分钟后');
        }
        const onCount = Object.keys(state.sessions || {}).length;
        if (onCount === 0) statusLines.push('当前没有任何会话开启自动唤醒');
        const unreadCount = Object.keys(state.unread || {}).length;
        if (unreadCount > 0) statusLines.push('当前有 ' + unreadCount + ' 条未读提醒，挂在对应会话行尾');
        if (state.lastError) statusLines.push('最近错误：' + state.lastError);
      }

      return h('div', { className: 'dsk-set' },
        h('style', null, CSS),
        h('h3', null, '会话看护'),
        h('p', { className: 'lead' },
          '一个插件管两件事：会话空闲够久时自动唤醒一次；会话开工时查记忆有没有更新、开场自查、超时催总结。',
          '唤醒按会话开关，新会话默认关闭；看护默认关闭，打开后对当前会话生效。'),

        h('h4', null, '唤醒'),
        h('div', { className: 'dsk-card' },
          h('div', { className: 'dsk-row' },
            h('div', { className: 'dsk-label' },
              '行为模式',
              h('div', { className: 'dsk-hint' },
                '只说话：仅输出文字，可查看但不修改任何文件。可操作：可读取文件、执行命令、修改内容。')),
            h('div', { className: 'dsk-ctl' }, modeSeg)),
          h('div', { className: 'dsk-row' },
            h('div', { className: 'dsk-label' },
              '工具行按钮',
              h('div', { className: 'dsk-hint' }, '是否在对话框工具行显示会话开关按钮（仅影响当前浏览器）。')),
            h('div', { className: 'dsk-ctl' },
              h(Check, { value: showChip, label: '工具行按钮', onChange: persistShowChip }))),
          numRows(WAKE_FIELDS)),

        h('h4', null, '会话'),
        h('div', { className: 'dsk-card' },
          sessionRows.length
            ? sessionRows
            : h('div', { className: 'dsk-empty' }, '当前没有打开的会话。打开一个会话后，可在对话框工具行或这里为它单独开启。')),

        h('h4', null, '会话看护'),
        h('div', { className: 'dsk-card' },
          h('div', { className: 'dsk-row' },
            h('div', { className: 'dsk-label' },
              '开启看护',
              h('div', { className: 'dsk-hint' },
                '记忆有更新时点名文件、开场自查体检与市场关注、超时催总结。关闭后不扫描、不提醒。')),
            h('div', { className: 'dsk-ctl' },
              h(Check, { value: draft.notify === true, label: '开启看护', onChange: function (next) { setValue('notify', next); } }))),
          numRows(KEEP_FIELDS)),

        h('div', { className: 'dsk-actions' },
          h('button', { className: 'dsk-btn primary', type: 'button', disabled: busy, onClick: save },
            busy ? '保存中…' : '保存'),
          h('button', { className: 'dsk-btn', type: 'button', disabled: busy, onClick: reset }, '恢复默认'),
          h('button', { className: 'dsk-btn', type: 'button', disabled: triggerBusy, onClick: triggerNow },
            triggerBusy ? '触发中…' : '立即触发一次'),
          notice ? h('span', { className: 'dsk-note ' + notice.kind }, notice.text) : null),

        statusLines.length ? h('div', { className: 'dsk-status' }, statusLines.map(function (line, i) {
          return h('div', { key: i }, line);
        })) : null);
    }

    /* ---------------- 工具行按钮（当前会话） ---------------- */

    function Chip(props) {
      const state = useKeeper();
      const [show, setShow] = React.useState(function () {
        try { return window.localStorage.getItem(LS_CHIP) !== '0'; } catch { return true; }
      });
      const [busy, setBusy] = React.useState(false);
      // 本地乐观值：点下去立刻变样，别等下一轮轮询。
      const [overlay, setOverlay] = React.useState(null);

      React.useEffect(function () {
        const sync = function () {
          try { setShow(window.localStorage.getItem(LS_CHIP) !== '0'); } catch {}
        };
        window.addEventListener('dsk-chip', sync);
        window.addEventListener('storage', sync);
        return function () {
          window.removeEventListener('dsk-chip', sync);
          window.removeEventListener('storage', sync);
        };
      }, []);

      React.useEffect(function () {
        if (state) setOverlay(null);
      }, [state]);

      if (!show) return null;

      const sessionId = sessionIdOf(props);
      const on = overlay !== null ? overlay : isSessionOn(state, sessionId);

      const titleLines = sessionId
        ? [
          '自动唤醒 · 本会话' + (on ? '已开启' : '未开启') + '，点击' + (on ? '关闭' : '开启'),
          ...(state
            ? [
              '今日已触发 ' + state.firedToday + '/' + state.config.maxPerDay + ' 次',
              state.nextInMin <= 0 ? '下一次判定即将进行' : '下一次判定约 ' + state.nextInMin + ' 分钟后',
            ]
            : []),
        ]
        : ['自动唤醒 · 未识别当前会话'];

      const toggle = function () {
        if (busy || !sessionId) return;
        const next = !on;
        setBusy(true);
        setOverlay(next);
        setSession(sessionId, next)
          .then(function (data) {
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            store.apply(data.state);
          })
          .catch(function () { setOverlay(null); })
          .finally(function () { setBusy(false); });
      };

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('button', {
          type: 'button',
          className: 'dsk-chip' + (on ? ' on' : '') + (busy ? ' busy' : ''),
          title: titleLines.join('\n'),
          'aria-pressed': on,
          disabled: !sessionId,
          onClick: toggle,
        },
          h('span', { className: 'dsk-dot' }),
          h('span', null, '自动唤醒')));
    }

    /* ---------------- 会话栏标识（非交互） ---------------- */

    function RowBadge(props) {
      const state = useKeeper();
      const sessionId = props ? props.sessionId : null;
      if (!sessionId || !state) return null;
      const on = isSessionOn(state, sessionId);
      const unread = hasUnread(state, sessionId);
      if (!on && !unread) return null;
      return h(React.Fragment, null,
        on ? h('span', { className: 'dsk-row-dot', title: '自动唤醒已开启' }) : null,
        unread ? h('span', { className: 'dsk-row-ring', title: '有未读提醒' }) : null);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 总设置页：设置 → 会话看护
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            { name: 'settings.section', id: 'dsh-session-keeper', order: 36, label: '会话看护' },
            SettingsPanel
          );
        });
        // 插件详情页：配置卡片。本地 link 装的是 @local/…，发布是 dsh-soda-…，两个 key 都注册。
        ;['dsh-soda-session-keeper', '@local/dsh-session-keeper'].forEach(function (pkgKey) {
          ctx.slots.inject('plugins.bundle.config', function () {
            return ctx.slots.register(
              { name: 'plugins.bundle.config', key: pkgKey },
              SettingsPanel
            );
          });
        });
        // 对话框工具行：当前会话的唤醒开关
        ctx.slots.inject('conversation.input.left', function () {
          return ctx.slots.register({
            name: 'conversation.input.left',
            id: 'dsh-session-keeper',
            order: 40,
            label: '自动唤醒',
          }, Chip);
        });
        // 会话栏行尾：唤醒开着 = 实心点；有未读提醒 = 空心环
        ctx.slots.inject('sidebar.session.row.trailing', function () {
          return ctx.slots.register({
            name: 'sidebar.session.row.trailing',
            id: 'dsh-session-keeper',
            order: 60,
            label: '会话看护',
          }, RowBadge);
        });
      },
    };
  },
});
