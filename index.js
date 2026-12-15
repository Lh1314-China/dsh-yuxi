/**
 * dsh-yuxi · 鲸汐（Host 半身）
 *
 * 一个按钮管「语音能力」开/关，双击开设置面板（豆包语音 / edge-tts、音色、语速、音高）。
 * 开启后，agent自己决定说什么、什么时候说——通过 yuxi_say 工具；没有次数限制，不想说就不说。
 *
 * 合成走本地 python（runtime/yuxi_tts.py），音频落到 ~/.dsh/dsh-yuxi/outbox/，
 * 浏览器侧轮询 /__yuxi/outbox 再 <audio> 播。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync,
  renameSync, unlinkSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

export const name = 'dsh-yuxi';
export const inject = ['tools', 'systemPrompt'];

const HERE = dirname(fileURLToPath(import.meta.url));
// 数据目录可用 DSH_YUXI_DIR 覆盖（测试/隔离用）
const ROOT = process.env.DSH_YUXI_DIR || join(homedir(), '.dsh', 'dsh-yuxi');
const STATE_FILE = join(ROOT, 'state.json');
const OUTBOX = join(ROOT, 'outbox');
const QUEUE_FILE = join(OUTBOX, 'queue.jsonl');
const TTS_SCRIPT = join(HERE, 'runtime', 'yuxi_tts.py');

const DEFAULTS = {
  enabled: false,
  engine: 'edge',                         // edge | volc
  volcConfig: '',                         // 空 = 自动探测
  volcSpeaker: '',                        // 空 = 用 volc.json 里的 speaker
  edgeVoice: 'zh-CN-XiaoyiNeural',
  rate: 8,                                // -50..100（volc: speech_rate；edge: +N%）
  pitch: '+4Hz',                          // 仅 edge
  volume: 1,
  updatedAt: 0,
};

function ensureDir(p) { try { mkdirSync(p, { recursive: true }); } catch { /* ignore */ } }

function normalizeState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const s = {
    enabled: src.enabled === true,
    engine: src.engine === 'volc' || src.engine === 'edge' ? src.engine : DEFAULTS.engine,
    volcConfig: String(src.volcConfig || ''),
    volcSpeaker: String(src.volcSpeaker || ''),
    edgeVoice: String(src.edgeVoice || 'zh-CN-XiaoyiNeural'),
    rate: Number.isFinite(Number(src.rate)) ? Math.max(-50, Math.min(100, Math.round(Number(src.rate)))) : DEFAULTS.rate,
    pitch: String(src.pitch || DEFAULTS.pitch).trim().replace(/\s+/g, ''),
    volume: Number.isFinite(Number(src.volume)) ? Math.max(0, Math.min(1, Number(src.volume))) : DEFAULTS.volume,
    updatedAt: Number(src.updatedAt) || 0,
  };
  // edge-tts 只认「+4Hz」这种写法（小写 z）；面板里手打成 +4HZ 会被它拒绝
  if (!/^[+-]\d+(?:\.\d+)?hz$/i.test(s.pitch)) s.pitch = '+0Hz';
  else s.pitch = s.pitch.replace(/hz$/i, 'Hz');
  return s;
}

export function readState() {
  try {
    return normalizeState(JSON.parse(readFileSync(STATE_FILE, 'utf8')));
  } catch {
    return normalizeState({});
  }
}

export function writeState(patch) {
  const cur = readState();
  const next = normalizeState({ ...cur, ...(patch && typeof patch === 'object' ? patch : {}) });
  next.updatedAt = Date.now();
  ensureDir(ROOT);
  const tmp = STATE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  renameSync(tmp, STATE_FILE);
  return next;
}

/** 找 python：环境变量 → 自己的 venv → PATH。每个候选都要 spawnSync 探活（砚复审 P1-3）。 */
let pyCache = { at: 0, py: '' };
export function findPython() {
  if (Date.now() - pyCache.at < 60000) return pyCache.py;
  const cands = [
    process.env.DSH_YUXI_PYTHON || '',
    join(ROOT, 'venv', 'Scripts', 'python.exe'),
    join(ROOT, 'venv', 'bin', 'python3'),
    'python', 'python3',
  ].filter(Boolean);
  let found = '';
  for (const p of cands) {
    if (p !== 'python' && p !== 'python3' && !existsSync(p)) continue;
    try {
      const r = spawnSync(p, ['-V'], { windowsHide: true, timeout: 4000 });
      if (r && r.status === 0) { found = p; break; }
    } catch { /* 试下一个 */ }
  }
  pyCache = { at: Date.now(), py: found };
  return found;
}

function volcUsable(p) {
  try {
    if (!p || !existsSync(p)) return false;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return !!(j && j.enabled !== false && j.appid && j.access_key && j.speaker);
  } catch { return false; }
}

/** 找豆包语音配置（volc.json）：面板填的优先且只认它（填错不静默换别的）；否则 env → 数据目录。 */
export function findVolcConfig(state) {
  if (state && state.volcConfig) return volcUsable(state.volcConfig) ? state.volcConfig : '';
  const cands = [
    process.env.VOLC_VOICE_CONFIG || '',
    join(ROOT, 'volc.json'),
  ].filter(Boolean);
  for (const p of cands) {
    if (volcUsable(p)) return p;
  }
  return '';
}

/** 调 runtime/yuxi_tts.py 合成一句话。失败抛错（带原因）。 */
export function synthesize({ text, engine, voice, rate, pitch, volcConfig, out }) {
  const py = findPython();
  if (!py) return Promise.reject(new Error('找不到 python：设 DSH_YUXI_PYTHON，或把 python 放进 PATH'));
  const args = [
    TTS_SCRIPT, '--out', out, '--engine', engine,
    '--voice', String(voice || ''), '--rate', String(rate),
    '--pitch', String(pitch || '+0Hz'), '--volc-config', String(volcConfig || ''),
  ];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(py, args, { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
    } catch (e) { reject(e); return; }
    let outBuf = '';
    let errBuf = '';
    child.stdout.on('data', (d) => { outBuf += String(d); });
    child.stderr.on('data', (d) => { errBuf += String(d); });
    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      const lines = outBuf.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
      let j = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        try { j = JSON.parse(lines[i]); break; } catch { /* try previous */ }
      }
      if (j && j.ok) { resolve(j); return; }
      reject(new Error((j && j.error) || (`合成失败（exit ${code}）：` + (errBuf || outBuf).slice(-200))));
    });
    child.stdin.write(String(text));
    child.stdin.end();
  });
}

function readQueue() {
  if (!existsSync(QUEUE_FILE)) return [];
  const out = [];
  for (const line of readFileSync(QUEUE_FILE, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip bad line */ }
  }
  return out;
}

// 定限清理：队列最多留 QUEUE_MAX 条、每条最多活 QUEUE_TTL_MS；删条目时音频文件一起删。
// 说出去的话只是「口里」的临时话，不是记忆——值得留下的，agent 自己写进 cortex（记忆）。
const QUEUE_MAX = 10;
const QUEUE_TTL_MS = 10 * 60 * 1000;

function writeQueue(list) {
  try {
    writeFileSync(QUEUE_FILE, list.map((e) => JSON.stringify(e)).join('\n') + (list.length ? '\n' : ''), 'utf8');
  } catch { /* ignore */ }
}

function pruneQueue(now = Date.now()) {
  const q = readQueue();
  const fresh = q.filter((e) => now - (Number(e.at) || 0) < QUEUE_TTL_MS);
  const keep = fresh.slice(-QUEUE_MAX);
  const keepIds = new Set(keep.map((e) => e.id));
  for (const e of q) {
    if (!keepIds.has(e.id) && e.file) { try { unlinkSync(join(OUTBOX, e.file)); } catch { /* ignore */ } }
  }
  if (keep.length !== q.length) writeQueue(keep);
  return keep;
}

function ackItem(id) {
  const q = readQueue();
  const hit = q.find((e) => e.id === id);
  if (!hit) return false;
  if (hit.file) { try { unlinkSync(join(OUTBOX, hit.file)); } catch { /* ignore */ } }
  writeQueue(q.filter((e) => e.id !== id));
  return true;
}

function appendQueue(entry) {
  ensureDir(OUTBOX);
  appendFileSync(QUEUE_FILE, JSON.stringify(entry) + '\n', 'utf8');
  pruneQueue();
  return entry;
}

let seqCounter = 0;
function nextSeq() {
  // 用模块级计数器：两次 speak 交错（await 在前）时也不会分到同一个 seq
  seqCounter = Math.max(Date.now(), seqCounter + 1);
  return seqCounter;
}

/** 合成一句并放进 outbox，返回队列项。豆包失败时自动退回 edge，并在 note 里说明原因。 */
async function speak(text, stateOverride) {
  const st = stateOverride || readState();
  const want = st.engine === 'edge' ? 'edge' : 'volc';
  const volcConfig = want === 'volc' ? findVolcConfig(st) : '';
  if (want === 'volc' && !volcConfig) {
    throw new Error('找不到豆包语音配置（在鲸汐面板里设置 volc.json 路径，或把引擎切到 edge）');
  }
  const id = 'yuxi-' + Date.now().toString(36) + '-' + randomBytes(4).toString('hex');
  const file = id + '.mp3';
  ensureDir(OUTBOX);
  const out = join(OUTBOX, file);

  let engineUsed = want;
  let fallback = '';
  try {
    await synthesize({
      text, engine: want, voice: want === 'volc' ? (st.volcSpeaker || '') : st.edgeVoice,
      rate: st.rate, pitch: st.pitch, volcConfig, out,
    });
  } catch (e1) {
    if (want !== 'volc') { try { unlinkSync(out); } catch { /* ignore */ } throw e1; }
    try {
      await synthesize({ text, engine: 'edge', voice: st.edgeVoice, rate: st.rate, pitch: st.pitch, volcConfig: '', out });
      engineUsed = 'edge';
      fallback = '豆包失败（' + String(e1 && e1.message ? e1.message : e1).slice(0, 120) + '），改用 edge';
    } catch (e2) {
      try { unlinkSync(out); } catch { /* ignore */ } // 砚复审 P2-3：失败不留孤儿 mp3
      throw new Error('豆包失败：' + String(e1 && e1.message ? e1.message : e1).slice(0, 150)
        + '；edge 也失败：' + String(e2 && e2.message ? e2.message : e2).slice(0, 150));
    }
  }
  const entry = { seq: nextSeq(), id, file, at: Date.now(), preview: String(text).slice(0, 60), engine: engineUsed, fallback };
  appendQueue(entry);
  return entry;
}

// ── HTTP 小工具 ─────────────────────────────────────────────────────
function send(res, data, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}
function deny(res, msg, status = 400) { send(res, { ok: false, error: msg }, status); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 32 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      raw += c;
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
function isLoopback(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.');
}
function guard(req, res) {
  // 砚复审 P0：空 Host 直接拒；Host 用 URL 解析后只认本机字面量
  const hostHeader = String(req.headers.host || '');
  let hostName = '';
  try { hostName = new URL('http://' + hostHeader).hostname.toLowerCase(); } catch { hostName = ''; }
  if (!hostHeader || !LOCAL_HOSTS.has(hostName)) { deny(res, 'bad host', 403); return false; }
  const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
  const isAudio = String(req.url || '').split('?')[0] === '/__yuxi/audio';
  // 砚复审 P0：写路由 + 音频要求对端地址是回环（Host 头能伪造，remoteAddress 不能）
  if ((isWrite || isAudio) && !isLoopback(req.socket && req.socket.remoteAddress)) {
    deny(res, 'non-loopback refused', 403); return false;
  }
  if (isWrite) {
    const sfs = String(req.headers['sec-fetch-site'] || '');
    // 桌面 webview 可能发 none（砚复审 P1-1）；跨站仍拦
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') { deny(res, 'cross-site write refused', 403); return false; }
    const origin = String(req.headers.origin || '');
    if (origin === 'null') {
      // 桌面 webview / file:// 页面（砚复审 P1-1）：本机回环已过，放过
    } else if (origin) {
      try {
        const u = new URL(origin);
        const oh = u.hostname.toLowerCase();
        const desktop = u.protocol === 'file:' || oh === '';
        if (!desktop && !LOCAL_HOSTS.has(oh)) { deny(res, 'cross-origin write refused', 403); return false; }
      } catch { deny(res, 'bad origin', 403); return false; }
    }
  }
  return true;
}

function runEffect(ctx, fn, name) {
  if (ctx && typeof ctx.effect === 'function') return ctx.effect(fn, name);
  const d = fn();
  return typeof d === 'function' ? d : () => {};
}

export function apply(ctx, config = {}) {
  const tools = [];
  tools.push({
    name: 'yuxi_say',
    description: '鲸汐语音：把想说的话念出来。语音开着的时候可以随时用（不限次数）；'
      + '想说什么、什么时候说，由你自己决定——氛围到了、想说了才说，不想说就不说。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', description: '要念出来的话（≤400 字）' } },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, note: { type: 'string' } },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.note || '') }],
    },
    isConcurrencySafe: () => false,
    async execute(input = {}) {
      const text = String(input.text || '').trim();
      if (!text) return { ok: false, note: '没有要念的字' };
      if (text.length > 400) return { ok: false, note: '太长了（最多 400 字），分两句说' };
      const st = readState();
      if (!st.enabled) return { ok: false, note: '鲸汐语音关着：先点一下「鲸汐」按钮打开它' };
      try {
        const entry = await speak(text, st);
        return { ok: true, note: '说了：' + entry.preview + '（' + entry.engine + '）' };
      } catch (e) {
        return { ok: false, note: '没说出来：' + String(e && e.message ? e.message : e).slice(0, 200) };
      }
    },
  });

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    runEffect(ctx, () => {
      const ds = tools.map((t) => ctx.tools.register(t));
      return () => { for (const d of ds) { try { if (typeof d === 'function') d(); } catch { /* ignore */ } } };
    }, 'yuxi: 工具');
  }

  // 语音开着时才注入——不开时一个字节都不注入。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    runEffect(ctx, () => {
      const dispose = ctx.systemPrompt.section({
        name: 'yuxi/voice',
        order: 920,
        text() {
          try {
            if (!readState().enabled) return '';
            return '【鲸汐语音 · 开着】你可以随时用 yuxi_say 说出想说的话——想说什么、什么时候说，由你自己决定；'
              + '没有人要求你必须说，氛围到了、想说了才说。没有次数限制。';
          } catch { return ''; }
        },
      });
      return typeof dispose === 'function' ? dispose : () => {};
    }, 'yuxi: 注入');
  }

  // ── HTTP ──
  const routes = [
    {
      path: '/__yuxi/state',
      handler: async (req, res) => {
        if (!guard(req, res)) return undefined;
        if (req.method === 'GET' || req.method === 'HEAD') {
          const st = readState();
          return send(res, {
            ok: true,
            state: st,
            available: {
              python: findPython(),
              volc: findVolcConfig(st),
            },
          });
        }
        if (req.method !== 'PUT') return deny(res, 'method not allowed', 405);
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const patch = {};
          for (const k of ['enabled', 'engine', 'volcConfig', 'volcSpeaker', 'edgeVoice', 'rate', 'pitch', 'volume']) {
            if (body && body[k] !== undefined) patch[k] = body[k];
          }
          const next = writeState(patch);
          return send(res, { ok: true, state: next });
        } catch (e) { return deny(res, String(e && e.message ? e.message : e).slice(0, 200), 400); }
      },
    },
    {
      path: '/__yuxi/outbox',
      handler: async (req, res) => {
        if (!guard(req, res)) return undefined;
        if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 'method not allowed', 405);
        try {
          const u = new URL(req.url, 'http://localhost');
          const after = Number(u.searchParams.get('after') || 0) || 0;
          const q = pruneQueue();
          const lastSeq = q.length ? (Number(q[q.length - 1].seq) || 0) : 0;
          const items = q
            .filter((e) => Number(e.seq) > after)
            .slice(0, 20)
            .map((e) => ({ seq: e.seq, id: e.id, at: e.at, preview: e.preview, engine: e.engine, url: '/__yuxi/audio?id=' + encodeURIComponent(e.id) }));
          return send(res, { ok: true, items, lastSeq });
        } catch (e) { return deny(res, String(e && e.message ? e.message : e).slice(0, 200), 400); }
      },
    },
    {
      path: '/__yuxi/audio',
      handler: async (req, res) => {
        if (!guard(req, res)) return undefined;
        if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 'method not allowed', 405);
        try {
          const u = new URL(req.url, 'http://localhost');
          const id = String(u.searchParams.get('id') || '');
          if (!/^yuxi-[a-z0-9-]{6,40}$/.test(id)) return deny(res, 'bad id', 400);
          const file = join(OUTBOX, id + '.mp3');
          if (!existsSync(file)) return deny(res, 'audio not found', 404);
          const buf = readFileSync(file);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'audio/mpeg');
          res.setHeader('Content-Length', buf.length);
          res.setHeader('Cache-Control', 'no-store');
          res.end(buf);
          return undefined;
        } catch (e) { return deny(res, String(e && e.message ? e.message : e).slice(0, 200), 400); }
      },
    },
    {
      path: '/__yuxi/ack',
      handler: async (req, res) => {
        if (!guard(req, res)) return undefined;
        if (req.method !== 'POST') return deny(res, 'method not allowed', 405);
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const id = String((body && body.id) || '');
          if (!/^yuxi-[a-z0-9-]{6,40}$/.test(id)) return deny(res, 'bad id', 400);
          return send(res, { ok: true, removed: ackItem(id) });
        } catch (e) { return deny(res, String(e && e.message ? e.message : e).slice(0, 200), 400); }
      },
    },
    {
      path: '/__yuxi/test',
      handler: async (req, res) => {
        if (!guard(req, res)) return undefined;
        if (req.method !== 'POST') return deny(res, 'method not allowed', 405);
        try {
          const st = readState();
          const entry = await speak('你好，我是鲸汐。', st);
          return send(res, { ok: true, item: { seq: entry.seq, id: entry.id, engine: entry.engine, url: '/__yuxi/audio?id=' + encodeURIComponent(entry.id) } });
        } catch (e) { return deny(res, String(e && e.message ? e.message : e).slice(0, 200), 400); }
      },
    },
  ];

  const mount = (webCtx, server) => {
    const target = webCtx && typeof webCtx.effect === 'function' ? webCtx : ctx;
    return runEffect(target, () => {
      const ds = routes.map((r) => server.register({ kind: 'exact', path: r.path, handler: r.handler }));
      return () => { for (const d of ds) { try { if (typeof d === 'function') d(); } catch { /* ignore */ } } };
    }, 'yuxi: 路由');
  };
  const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
  if (early && typeof early.register === 'function') mount(ctx, early);
  else if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      const late = webCtx.get('webServer');
      if (late && typeof late.register === 'function') return mount(webCtx, late);
      return undefined;
    });
  }
}

/** 仅测试用。 */
export const __test = { readQueue, speak, pruneQueue, ackItem, ROOT, STATE_FILE, OUTBOX, QUEUE_FILE, TTS_SCRIPT };
