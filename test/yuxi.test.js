import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP = mkdtempSync(join(tmpdir(), 'dsh-yuxi-test-'));
process.env.DSH_YUXI_DIR = TMP;
const mod = await import('../index.js');
const { apply, readState, writeState, findVolcConfig, __test } = mod;

function makeCtx() {
  const seen = { tools: [], sections: [], routes: [] };
  const ctx = {
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
    tools: { register(t) { seen.tools.push(t); return () => {}; } },
    systemPrompt: { section(s) { seen.sections.push(s); return () => {}; } },
    get(k) {
      if (k === 'webServer') return { register(r) { seen.routes.push(r); return () => {}; } };
      return undefined;
    },
    inject() {},
  };
  return { ctx, seen };
}

function call(route, { method = 'GET', url = '/', body = '', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const hr = { status: 0, payload: '' };
    const req = {
      method, url,
      headers: { host: '127.0.0.1', ...headers },
      socket: { remoteAddress },
      on(ev, fn) { if (ev === 'data' && body) fn(Buffer.from(body)); else if (ev === 'end') fn(); },
    };
    const res = {
      setHeader() {},
      set statusCode(v) { hr.status = v; },
      get statusCode() { return hr.status; },
      end(s) { hr.payload = typeof s === 'string' ? s : String(s); resolve(hr); },
    };
    try {
      const out = route.handler(req, res);
      if (out && typeof out.then === 'function') out.then(() => { if (!hr.payload) resolve(hr); }).catch((e) => resolve({ status: -1, payload: 'THROW: ' + e.message }));
    } catch (e) { resolve({ status: -1, payload: 'THROW: ' + e.message }); }
  });
}

test('默认设置：关着、edge（开箱即用）、语速 8、音高 +4Hz', () => {
  const s = readState();
  assert.equal(s.enabled, false);
  assert.equal(s.engine, 'edge');
  assert.equal(s.rate, 8);
  assert.equal(s.pitch, '+4Hz');
});

test('pitch 规范化：+4HZ 会被写成 +4Hz（edge-tts 只认小写），非法值回退 +0Hz', () => {
  assert.equal(writeState({ pitch: '+4HZ' }).pitch, '+4Hz');
  assert.equal(writeState({ pitch: '4Hz' }).pitch, '+0Hz');
  assert.equal(writeState({ pitch: '+4hz' }).pitch, '+4Hz');
  writeState({ pitch: '+4Hz' });
});

test('写入校验：rate 夹在 -50..100，volume 夹在 0..1', () => {
  const s = writeState({ enabled: true, rate: 999, volume: 5, engine: 'bogus' });
  assert.equal(s.enabled, true);
  assert.equal(s.rate, 100);
  assert.equal(s.volume, 1);
  assert.equal(s.engine, 'edge', '非法引擎回退到默认');
  assert.equal(readState().enabled, true);
  writeState({ enabled: false });
});

test('volc 配置探测：给了有效的就用它；enabled=false 不算可用', () => {
  const cfg = join(TMP, 'volc.json');
  writeFileSync(cfg, JSON.stringify({ enabled: true, appid: 'a', access_key: 'b', speaker: 's' }), 'utf8');
  assert.equal(findVolcConfig({ ...readState(), volcConfig: cfg }), cfg);
  writeFileSync(cfg, JSON.stringify({ enabled: false, appid: 'a', access_key: 'b', speaker: 's' }), 'utf8');
  assert.notEqual(findVolcConfig({ ...readState(), volcConfig: cfg }), cfg, 'enabled=false 不算可用');
});

test('注入：关着不注入任何字，开着写明 yuxi_say 且无次数限制', () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  assert.equal(seen.sections.length, 1);
  const text = seen.sections[0].text;
  writeState({ enabled: false });
  assert.equal(text(), '');
  writeState({ enabled: true });
  const on = text();
  assert.match(on, /yuxi_say/);
  assert.match(on, /没有次数限制/);
  writeState({ enabled: false });
});

test('工具 yuxi_say：关着时明确拒绝，不静默', async () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const tool = seen.tools.find((t) => t.name === 'yuxi_say');
  assert.ok(tool);
  const r = await tool.execute({ text: '你好' });
  assert.equal(r.ok, false);
  assert.match(r.note, /关着/);
});

test('路由表齐：5 条', () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const paths = seen.routes.map((r) => r.path).sort();
  assert.deepEqual(paths, ['/__yuxi/ack', '/__yuxi/audio', '/__yuxi/outbox', '/__yuxi/state', '/__yuxi/test']);
});

test('outbox 路由：空队列也返回 ok 和 lastSeq=0', async () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const route = seen.routes.find((r) => r.path === '/__yuxi/outbox');
  const r = await call(route, { method: 'GET', url: '/__yuxi/outbox?after=0', headers: {} });
  assert.equal(r.status, 200);
  const j = JSON.parse(r.payload);
  assert.equal(j.ok, true);
  assert.equal(j.lastSeq, 0);
  assert.deepEqual(j.items, []);
});

test('砚复审 P0：guard 空 Host / 伪造 Host / 非回环地址全拒', async () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const st = seen.routes.find((r) => r.path === '/__yuxi/state');
  const audio = seen.routes.find((r) => r.path === '/__yuxi/audio');
  const put = (opt) => call(st, { method: 'PUT', url: '/__yuxi/state', body: JSON.stringify({ enabled: true }), headers: { 'sec-fetch-site': 'same-origin', ...(opt.headers || {}) }, remoteAddress: opt.remoteAddress });
  assert.equal((await put({ headers: { host: '' } })).status, 403, '空 Host 要拒');
  assert.equal((await put({ headers: { host: 'evil.com' } })).status, 403, '伪造 Host 要拒');
  assert.equal((await put({ remoteAddress: '192.168.1.5' })).status, 403, '非回环地址要拒（哪怕 Host 写着 127.0.0.1）');
  assert.equal((await call(audio, { method: 'GET', url: '/__yuxi/audio?id=yuxi-abcdef12', remoteAddress: '10.0.0.9' })).status, 403, '音频非回环要拒');
  assert.equal((await put({ headers: { origin: 'http://evil.com' } })).status, 403, '跨站 Origin 要拒');
  assert.equal((await put({ headers: { origin: 'null' } })).status, 200, '桌面 webview 的 Origin:null 要放过');
  writeState({ enabled: false });
});

test('砚复审 P1：显式填了错的 volcConfig 不静默换别的；非法 rate 回默认 8', () => {
  assert.equal(findVolcConfig({ ...readState(), volcConfig: join(TMP, 'nope.json') }), '');
  assert.equal(writeState({ rate: 'abc' }).rate, 8);
  writeState({ rate: 8 });
});

test('state 路由：PUT enabled 生效', async () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const route = seen.routes.find((r) => r.path === '/__yuxi/state');
  const r = await call(route, { method: 'PUT', url: '/__yuxi/state', body: JSON.stringify({ enabled: true }), headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.payload).state.enabled, true);
  writeState({ enabled: false });
});

test('定限清理：过期条目和超额条目被删（音频文件一起删）', async () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const outbox = seen.routes.find((r) => r.path === '/__yuxi/outbox');
  const dir = __test.OUTBOX;
  mkdirSync(dir, { recursive: true });
  const oldId = 'yuxi-old-11111111';
  writeFileSync(join(dir, oldId + '.mp3'), 'x');
  const lines = [JSON.stringify({ id: oldId, file: oldId + '.mp3', at: Date.now() - 11 * 60 * 1000, seq: 1 })];
  for (let i = 0; i < 11; i++) {
    const id = 'yuxi-new-' + String(i).padStart(8, '0');
    writeFileSync(join(dir, id + '.mp3'), 'x');
    lines.push(JSON.stringify({ id, file: id + '.mp3', at: Date.now() - 1000 + i, seq: 100 + i }));
  }
  writeFileSync(__test.QUEUE_FILE, lines.join('\n') + '\n', 'utf8');
  const r = await call(outbox, { method: 'GET', url: '/__yuxi/outbox?after=0', headers: {} });
  const j = JSON.parse(r.payload);
  assert.equal(j.ok, true);
  assert.equal(j.items.length, 10, '最多留 10 条');
  assert.equal(existsSync(join(dir, oldId + '.mp3')), false, '过期音频文件被删');
  assert.equal(j.items.some((e) => e.id === oldId), false, '过期条目被清');
});

test('ack：播完就删（队列条目 + 音频文件）', async () => {
  const { ctx, seen } = makeCtx();
  apply(ctx, {});
  const ack = seen.routes.find((r) => r.path === '/__yuxi/ack');
  const dir = __test.OUTBOX;
  const id = 'yuxi-ackme-abcdef12';
  writeFileSync(join(dir, id + '.mp3'), 'x');
  writeFileSync(__test.QUEUE_FILE, JSON.stringify({ id, file: id + '.mp3', at: Date.now(), seq: Date.now() }) + '\n', 'utf8');
  const r = await call(ack, { method: 'POST', url: '/__yuxi/ack', body: JSON.stringify({ id }), headers: { 'sec-fetch-site': 'same-origin' } });
  const j = JSON.parse(r.payload);
  assert.equal(j.ok, true);
  assert.equal(j.removed, true);
  assert.equal(__test.readQueue().length, 0);
  assert.equal(existsSync(join(dir, id + '.mp3')), false);
});
