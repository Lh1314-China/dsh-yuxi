/**
 * dsh-yuxi · 鲸汐（Client 半身）
 *
 * 输入框旁一个按钮（和潮声、月汐摆在一起）：
 *   单击 → 开/关语音能力
 *   双击 → 打开设置面板（豆包语音 / edge-tts、音色、语速、音高）
 * 语音开着时，轮询 /__yuxi/outbox；agent说了什么就 <audio> 播出来。
 */
window.__ModuleLoader__.load({
  id: 'dsh-yuxi',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const API = '/__yuxi';

    async function jget(url) {
      try {
        const r = await fetch(url, { cache: 'no-store' });
        return await r.json();
      } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }
    }
    async function jsend(method, url, body) {
      try {
        const r = await fetch(url, {
          method, cache: 'no-store', credentials: 'same-origin',
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        return await r.json();
      } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }
    }

    const pill = (active) => ({
      display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 10px',
      borderRadius: '999px', border: '1px solid var(--dsw-border, #d0d0d0)',
      background: active ? 'rgba(47,158,95,0.12)' : 'transparent',
      color: 'inherit', cursor: 'pointer', fontSize: '12px', lineHeight: '18px',
    });
    const field = {
      width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 8,
      border: '1px solid rgba(128,128,128,0.3)', background: 'rgba(0,0,0,0.18)',
      color: 'inherit', fontSize: 12, outline: 'none',
    };

    return {
      inject: ['slots'],
      apply(ctx) {
        function YuxiButton() {
          const [state, setState] = useState(null);
          const [available, setAvailable] = useState({});
          const [open, setOpen] = useState(false);
          const [form, setForm] = useState(null);
          const [note, setNote] = useState('');
          const [busy, setBusy] = useState(false);

          const clickTimer = useRef(null);
          const afterSeq = useRef(0);
          const queueRef = useRef([]);
          const playingRef = useRef(false);
          const playingIdRef = useRef('');
          const audioRef = useRef(null);
          const volumeRef = useRef(1);

          const loadState = useCallback(async () => {
            const r = await jget(API + '/state');
            if (r && r.ok) {
              setState(r.state);
              setAvailable(r.available || {});
              volumeRef.current = typeof r.state.volume === 'number' ? r.state.volume : 1;
            }
          }, []);
          useEffect(() => { void loadState(); }, [loadState]);

          // 打开时先跳到当前队尾：只播「打开之后」agent说的，不重播旧语音
          const syncWatermark = useCallback(async () => {
            const r = await jget(API + '/outbox?after=0');
            if (r && r.ok && typeof r.lastSeq === 'number') afterSeq.current = r.lastSeq;
          }, []);

          const playNext = useCallback(() => {
            if (playingRef.current) return;
            const it = queueRef.current.shift();
            if (!it) return;
            playingRef.current = true;
            playingIdRef.current = it.id || '';
            try {
              const a = new Audio(it.url);
              a.volume = Math.max(0, Math.min(1, Number(volumeRef.current) || 1));
              audioRef.current = a;
              const done = () => {
                playingRef.current = false; audioRef.current = null; playingIdRef.current = '';
                // 说完就清：让 host 把这一条从口里收掉（音频文件 + 队列条目）
                if (it && it.id) { try { void jsend('POST', API + '/ack', { id: it.id }); } catch { /* ignore */ } }
                playNext();
              };
              a.onended = done;
              a.onerror = done;
              a.play().catch(() => {
                playingRef.current = false; audioRef.current = null; playingIdRef.current = '';
                setNote('浏览器拦了自动播放，点一下页面再试');
              });
            } catch { playingRef.current = false; playingIdRef.current = ''; }
          }, []);

          const enabled = !!(state && state.enabled);

          // 轮询 outbox：agent说了什么就播什么
          useEffect(() => {
            if (!enabled) { queueRef.current = []; return undefined; }
            let stopped = false;
            let timer = 0;
            const tick = async () => {
              if (stopped) return;
              const r = await jget(API + '/outbox?after=' + afterSeq.current);
              if (!r || !r.ok) return;
              const items = Array.isArray(r.items) ? r.items : [];
              for (const it of items) {
                // 已经在队列里 / 正在播的，不再重复压队（试听 + 轮询 的碰撞）
                if (playingIdRef.current === it.id || queueRef.current.some((q) => q.id === it.id)) continue;
                queueRef.current.push(it);
              }
              // 只推进到「实际拿到的最后一条」——中间被 slice(20) 截掉的下一轮还能拿到
              if (items.length) afterSeq.current = Math.max(afterSeq.current, Number(items[items.length - 1].seq) || 0);
              playNext();
            };
            const start = async () => {
              // 页面加载/刷新时 afterSeq 还是 0：先拿一次水位，不重播队列里的旧语音
              // ⚠️ 之前少了这一步——每次刷新都会把最近 10 条从头念一遍（12-15 修）
              if (afterSeq.current === 0) {
                const w = await jget(API + '/outbox?after=0');
                if (stopped) return;
                if (w && w.ok && typeof w.lastSeq === 'number') afterSeq.current = Math.max(afterSeq.current, w.lastSeq);
              }
              timer = setInterval(tick, 1200);
              void tick();
            };
            void start();
            return () => {
              stopped = true; if (timer) clearInterval(timer);
              // 关语音 / 卸载：当前这句立刻停，不再播
              try { if (audioRef.current) { audioRef.current.pause(); audioRef.current = null; } } catch { /* ignore */ }
              playingRef.current = false; playingIdRef.current = ''; queueRef.current = [];
            };
          }, [enabled, playNext]);

          const toggle = useCallback(async () => {
            if (!state || busy) return;
            setBusy(true);
            const next = !state.enabled;
            const r = await jsend('PUT', API + '/state', { enabled: next });
            if (r && r.ok) {
              setState(r.state);
              setNote('');
              if (next) {
                await syncWatermark();
                try { const a = new Audio(); a.volume = 0; a.play().catch(() => {}); } catch { /* ignore */ }
              }
            } else setNote('切换失败：' + ((r && r.error) || '未知错误'));
            setBusy(false);
          }, [state, busy, syncWatermark]);

          const onClick = useCallback(() => {
            if (clickTimer.current) return; // 第二次 click 交给 dblclick
            clickTimer.current = setTimeout(() => { clickTimer.current = null; void toggle(); }, 280);
          }, [toggle]);

          const onDoubleClick = useCallback(() => {
            if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; }
            setOpen(true);
            setForm({ ...(state || {}) });
            void loadState();
          }, [state, loadState]);

          const saveForm = useCallback(async () => {
            if (!form) return;
            const r = await jsend('PUT', API + '/state', {
              engine: form.engine, volcConfig: form.volcConfig, volcSpeaker: form.volcSpeaker,
              edgeVoice: form.edgeVoice, rate: Number(form.rate), pitch: form.pitch, volume: Number(form.volume),
            });
            if (r && r.ok) { setState(r.state); volumeRef.current = r.state.volume; setNote('已保存'); }
            else setNote('保存失败：' + ((r && r.error) || '未知错误'));
            setTimeout(() => setNote(''), 2500);
          }, [form]);

          const testVoice = useCallback(async () => {
            setNote('试听中…');
            const r = await jsend('POST', API + '/test', {});
            if (r && r.ok && r.item) {
              // 试听这条也会进 outbox 队列：先把水位推过它，否则轮询会再播一遍
              afterSeq.current = Math.max(afterSeq.current, Number(r.item.seq) || 0);
              if (playingIdRef.current !== r.item.id && !queueRef.current.some((q) => q.id === r.item.id)) {
                queueRef.current.push(r.item);
              }
              playNext();
              setNote('');
            } else setNote('试听失败：' + ((r && r.error) || '未知错误'));
          }, [playNext]);

          const dotColor = enabled ? '#2e9e5f' : 'var(--dsw-text-tertiary, #888)';

          return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            h('button', {
              type: 'button', onClick, onDoubleClick,
              title: '鲸汐：单击开/关语音能力；双击设置（豆包语音 / edge-tts、音色、语速、音高）',
              style: pill(enabled),
            },
              h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: dotColor } }),
              enabled ? '鲸汐 开' : '鲸汐 关'),
            note && !open ? h('span', { style: { fontSize: 11, opacity: 0.7, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, note) : null,

            open && form ? h('div', {
              style: {
                position: 'fixed', right: 24, bottom: 88, zIndex: 2147483000, width: 300,
                padding: 14, borderRadius: 14, fontSize: 12,
                background: 'rgba(20,24,36,0.97)', color: '#e6eaf2',
                border: '1px solid rgba(150,180,255,0.22)', boxShadow: '0 18px 48px rgba(0,0,0,0.5)',
                display: 'flex', flexDirection: 'column', gap: 9,
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
                h('span', { style: { fontWeight: 700, fontSize: 13 } }, '鲸汐 · 语音设置'),
                h('button', { type: 'button', onClick: () => setOpen(false), style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 14, opacity: 0.7 } }, '✕')),

              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, '语音引擎',
                h('select', { value: form.engine, style: field, onChange: (e) => setForm({ ...form, engine: e.target.value }) },
                  h('option', { value: 'volc' }, '豆包语音（火山 seed-tts-2.0）'),
                  h('option', { value: 'edge' }, 'edge-tts（本地/微软，无需密钥）'))),

              form.engine === 'volc' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, '音色（speaker，空 = 用 volc.json 里的）',
                  h('input', { value: form.volcSpeaker || '', placeholder: 'ICL_uranus_zh_female_tianmeijiaoqiao_tob', style: field, onChange: (e) => setForm({ ...form, volcSpeaker: e.target.value }) })),
                h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, 'volc.json 路径（空 = 自动探测）',
                  h('input', { value: form.volcConfig || '', placeholder: '~/.dsh/dsh-yuxi/volc.json', style: field, onChange: (e) => setForm({ ...form, volcConfig: e.target.value }) })))
                : h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, '音色（edge voice）',
                  h('input', { value: form.edgeVoice || '', placeholder: 'zh-CN-XiaoyiNeural', style: field, onChange: (e) => setForm({ ...form, edgeVoice: e.target.value }) })),

              form.engine === 'edge' ? h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, '音高（edge，例如 +4Hz）',
                h('input', { value: form.pitch || '+0Hz', style: field, onChange: (e) => setForm({ ...form, pitch: e.target.value }) })) : null,

              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, '语速：' + Number(form.rate || 0) + '%',
                h('input', { type: 'range', min: -50, max: 100, step: 1, value: Number(form.rate || 0), onChange: (e) => setForm({ ...form, rate: Number(e.target.value) }) })),

              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, '音量：' + Math.round(Number(form.volume || 1) * 100) + '%',
                h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: Number(form.volume || 1), onChange: (e) => setForm({ ...form, volume: Number(e.target.value) }) })),

              h('div', { style: { fontSize: 11, opacity: 0.65, lineHeight: 1.6 } },
                'python：' + (available.python ? '✓ ' + available.python : '✗ 没找到（设 DSH_YUXI_PYTHON）'),
                h('br'),
                '豆包配置：' + (available.volc ? '✓ 已找到' : '✗ 没找到（填路径，或切 edge）')),

              h('div', { style: { display: 'flex', gap: 8, marginTop: 2 } },
                h('button', { type: 'button', onClick: saveForm, style: { flex: 1, border: 'none', borderRadius: 9, padding: '7px 0', cursor: 'pointer', background: 'rgba(91,141,239,0.85)', color: '#fff', fontSize: 12, fontWeight: 600 } }, '保存'),
                h('button', { type: 'button', onClick: testVoice, style: { border: '1px solid rgba(150,180,255,0.3)', borderRadius: 9, padding: '7px 10px', cursor: 'pointer', background: 'transparent', color: 'inherit', fontSize: 12 } }, '试听'),
                h('button', { type: 'button', onClick: () => setOpen(false), style: { border: '1px solid rgba(150,180,255,0.3)', borderRadius: 9, padding: '7px 10px', cursor: 'pointer', background: 'transparent', color: 'inherit', fontSize: 12 } }, '关了')),
              note ? h('div', { style: { fontSize: 11, opacity: 0.8 } }, note) : null,
            ) : null);
        }

        ctx.slots.inject('conversation.composer.dock', () => {
          ctx.slots.register({
            name: 'conversation.composer.dock', id: 'yuxi', order: 22,
          }, YuxiButton);
        });
      },
    };
  },
});
