import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import inspector from 'node:inspector';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const cliArgs = process.argv.slice(2);
const posArgs = cliArgs.filter(a => !a.startsWith('--'));
const isScriptFirst = posArgs[0] && /\.user\.js$/i.test(posArgs[0]);
const defaultPool = fs.existsSync(path.join(__dir, 'real_har_pools.json'))
  ? path.join(__dir, 'real_har_pools.json')
  : path.join(__dir, 'zte_har_sanitized_pools.json');
const inputPath = (!isScriptFirst && posArgs[0]) || process.env.ZTE_HAR_PATH || (fs.existsSync(defaultPool) ? defaultPool : '');
if (!inputPath) {
  console.error('用法：node profile_real_har.mjs [router.har|pools.json] [script.user.js] [--ticks=5000] [--all-visible] [--profile]');
  process.exit(1);
}
const targetFile = isScriptFirst
  ? path.resolve(posArgs[0])
  : (posArgs[1] ? path.resolve(posArgs[1]) : path.resolve(__dir, '../new.user.js'));

function loadPools(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!raw?.log?.entries) return raw;
  const out = Object.create(null);
  for (const e of raw.log.entries) {
    const urlStr = e?.request?.url;
    const text = e?.response?.content?.text;
    if (!urlStr || !text) continue;
    let u;
    try { u = new URL(urlStr); } catch { continue; }
    const tag = u.searchParams.get('_tag');
    if (!tag) continue;
    const mac = u.searchParams.get('MACAddress');
    const key = mac ? `${tag}:${mac.toLowerCase()}` : tag;
    (out[key] ??= []).push(text);
    if (mac) (out[tag] ??= []).push(text);
  }
  return out;
}
const pools = loadPools(inputPath);

const idMap = new Map();
class StyleObj {
  constructor() { this._css = ''; }
  setProperty(k, v) { this[k] = v; }
  get cssText() { return this._css; }
  set cssText(v) { this._css = v; }
}
class ClassList {
  constructor(el) { this.el = el; }
  add(...cs) { const s = new Set(this.el.className.split(/\s+/).filter(Boolean)); cs.forEach(c => s.add(c)); this.el.className = [...s].join(' '); }
  remove(...cs) { const s = new Set(this.el.className.split(/\s+/).filter(Boolean)); cs.forEach(c => s.delete(c)); this.el.className = [...s].join(' '); }
  toggle(c, f) { const on = f === undefined ? !this.contains(c) : !!f; if (on) this.add(c); else this.remove(c); return on; }
  contains(c) { return this.el.className.split(/\s+/).includes(c); }
}
const mockCtx2D = {
  setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {}, roundRect() {}, rect() {},
  fill() {}, stroke() {}, moveTo() {}, lineTo() {}, setLineDash() {}, fillText() {},
  measureText() { return { width: 20 }; },
  fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '', textBaseline: ''
};
class TextNode {
  constructor(v = '') { this.nodeType = 3; this.nodeValue = String(v); this.parentNode = null; }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v); }
}
function matchSimple(el, sel) {
  if (el.nodeType !== 1) return false;
  if (sel === '[id]') return !!el.id;
  if (sel.startsWith('[') && sel.endsWith(']')) {
    const inner = sel.slice(1, -1), eq = inner.indexOf('=');
    return eq < 0 ? el.getAttribute(inner) !== null : el.getAttribute(inner.slice(0, eq)) === inner.slice(eq + 1).replace(/^["']|["']$/g, '');
  }
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el._clsSet.has(sel.slice(1).split(':not(')[0]);
  return el.tagName === sel.toUpperCase();
}
function matchSelector(el, sel) {
  const parts = sel.trim().split(/\s+/);
  if (!matchSimple(el, parts[parts.length - 1])) return false;
  if (parts.length === 1) return true;
  let cur = el.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchSimple(cur, parts[i])) cur = cur.parentNode;
    if (!cur) return false;
    cur = cur.parentNode;
  }
  return true;
}
function parseHTMLInto(parent, html) {
  parent.childNodes.length = 0; parent.firstChild = null;
  if (!html) return;
  const stack = [parent];
  const rx = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = rx.exec(html)) !== null) {
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) { if (m[4]) top.appendChild(new TextNode(m[4])); }
    else if (m[1]) { if (stack.length > 1) stack.pop(); }
    else {
      const tag = m[2].toLowerCase(), attrs = m[3] || '';
      const selfClose = attrs.endsWith('/') || tag === 'img' || tag === 'br' || tag === 'input' || tag === 'hr' || tag === 'path' || tag === 'rect' || tag === 'circle' || tag === 'stop';
      const el = new Element(tag);
      const arx = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = arx.exec(attrs)) !== null) {
        const k = am[1], v = am[2] ?? am[3] ?? am[4] ?? '';
        if (k === 'id') el.id = v; else if (k === 'class') el.className = v; else el._attrs[k] = v;
      }
      top.appendChild(el);
      if (!selfClose && tag !== 'svg') stack.push(el);
    }
  }
}
class Element {
  constructor(tag) {
    this.nodeType = 1; this.tagName = tag.toUpperCase();
    this._id = ''; this._cls = ''; this._clsSet = new Set(); this._attrs = Object.create(null);
    this.style = new StyleObj(); this.childNodes = []; this.firstChild = null; this.parentNode = null;
    this.classList = new ClassList(this);
    this.clientWidth = 520; this.clientHeight = 140; this.offsetWidth = 520; this.offsetHeight = 140;
    this.offsetLeft = 0; this.offsetTop = 0; this.title = '';
  }
  get id() { return this._id; }
  set id(v) { if (this._id) idMap.delete(this._id); this._id = v; if (v) idMap.set(v, this); }
  get className() { return this._cls; }
  set className(v) { this._cls = String(v); this._clsSet = new Set(this._cls.split(/\s+/).filter(Boolean)); }
  get children() { return this.childNodes.filter(c => c.nodeType === 1); }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
  }
  appendChild(ch) {
    if (ch.parentNode) { const i = ch.parentNode.childNodes.indexOf(ch); if (i >= 0) ch.parentNode.childNodes.splice(i, 1); }
    ch.parentNode = this; this.childNodes.push(ch); this.firstChild = this.childNodes[0] || null; return ch;
  }
  insertBefore(ch, ref) {
    if (ch.parentNode) { const i = ch.parentNode.childNodes.indexOf(ch); if (i >= 0) ch.parentNode.childNodes.splice(i, 1); }
    ch.parentNode = this; const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) this.childNodes.push(ch); else this.childNodes.splice(idx, 0, ch);
    this.firstChild = this.childNodes[0] || null; return ch;
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.childNodes.indexOf(this);
    if (i >= 0) this.parentNode.childNodes.splice(i, 1);
    this.parentNode.firstChild = this.parentNode.childNodes[0] || null; this.parentNode = null;
  }
  setAttribute(k, v) { if (k === 'id') this.id = v; else if (k === 'class') this.className = v; else this._attrs[k] = String(v); }
  getAttribute(k) { return k === 'id' ? this.id : k === 'class' ? this.className : (this._attrs[k] ?? null); }
  addEventListener() {}
  removeEventListener() {}
  setPointerCapture() {}
  getContext() { return mockCtx2D; }
  get innerHTML() { return this._html || ''; }
  set innerHTML(v) { this._html = String(v); parseHTMLInto(this, this._html); }
  get textContent() { return this.childNodes.map(c => c.textContent).join(''); }
  set textContent(v) { this.childNodes.length = 0; this.appendChild(new TextNode(v)); }
  closest(sel) { let c = this; while (c) { if (matchSimple(c, sel)) return c; c = c.parentNode; } return null; }
  querySelector(sel) {
    const sels = sel.split(',').map(s => s.trim());
    const dfs = node => {
      for (const ch of node.childNodes) if (ch.nodeType === 1) {
        for (const s of sels) if (matchSelector(ch, s)) return ch;
        const r = dfs(ch); if (r) return r;
      }
      return null;
    };
    return dfs(this);
  }
  querySelectorAll(sel) {
    const out = [], sels = sel.split(',').map(s => s.trim());
    const dfs = node => {
      for (const ch of node.childNodes) if (ch.nodeType === 1) {
        for (const s of sels) if (matchSelector(ch, s)) { out.push(ch); break; }
        dfs(ch);
      }
    };
    dfs(this); return out;
  }
  getElementsByClassName(cls) {
    const out = [];
    const dfs = node => {
      for (const ch of node.childNodes) if (ch.nodeType === 1) { if (ch._clsSet.has(cls)) out.push(ch); dfs(ch); }
    };
    dfs(this); return out;
  }
}

const TICKS = parseInt((cliArgs.find(a => a.startsWith('--ticks=')) || '').slice(8) || '5000', 10);
const doProfile = cliArgs.includes('--profile');
const allVisible = cliArgs.includes('--all-visible');
const visCap = allVisible ? 9999 : 8; // 模拟真实 1080p 视口同屏约 8 张设备卡

const docEl = new Element('html'), head = new Element('head'), body = new Element('body');
docEl.appendChild(head); docEl.appendChild(body);
const document = {
  documentElement: docEl, head, body,
  createElement: tag => new Element(tag),
  createTextNode: v => new TextNode(v),
  getElementById: id => idMap.get(id) || null,
  querySelector: sel => docEl.querySelector(sel),
  querySelectorAll: sel => docEl.querySelectorAll(sel),
  getElementsByClassName: cls => docEl.getElementsByClassName(cls),
  addEventListener() {}, hidden: false, visibilityState: 'visible', readyState: 'complete',
};

const timers = [];
const rafMap = new Map();
let nextRafId = 1;
const realSetTimeout = globalThis.setTimeout;
let errs = 0;
const origErr = console.error, origWarn = console.warn;
console.error = (...a) => { errs++; origErr(...a); };
console.warn = (...a) => { errs++; origWarn(...a); };

// 确定性虚拟时钟：按真实 3s/主周期、1s/物理口推进，触发真实 KiB/MiB/GiB 格式化分支并支持哈希等价校验
const BASE_EPOCH = 1735603200000;
let simNow = 100000;
const origPerf = globalThis.performance;
Object.defineProperty(globalThis, 'performance', {
  value: { now: () => simNow, timeOrigin: BASE_EPOCH },
  configurable: true
});
Date.now = () => BASE_EPOCH + simNow;

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
globalThis.document = document;
globalThis.devicePixelRatio = 1;
globalThis.location = { href: 'http://192.168.1.1/', hostname: '192.168.1.1', pathname: '/', origin: 'http://192.168.1.1' };
globalThis.XMLHttpRequest = class { open() {} send() {} };
globalThis.MutationObserver = class { observe() {} disconnect() {} };
globalThis.IntersectionObserver = class {
  constructor(cb) { this.cb = cb; this._n = 0; }
  observe(target) { this.cb([{ target, isIntersecting: (this._n++ < visCap) }]); }
  disconnect() { this._n = 0; }
};
globalThis.requestAnimationFrame = cb => { const id = nextRafId++; rafMap.set(id, cb); return id; };
globalThis.cancelAnimationFrame = id => { rafMap.delete(id); };
const gmStore = Object.create(null);
globalThis.GM_getValue = (k, d) => (k in gmStore ? gmStore[k] : d);
globalThis.GM_setValue = (k, v) => { gmStore[k] = v; };
globalThis.GM_info = { script: { version: '6.3.9' } };
globalThis.setInterval = (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, type: 'interval' }); return id; };
globalThis.clearInterval = () => {};
globalThis.setTimeout = (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, type: 'timeout' }); return id; };
globalThis.clearTimeout = () => {};

// 极速 mock fetch：用 indexOf 代替 new URL()（压测底噪直接砍半，提升 A/B 信噪比）
let simTick = 0;
const fetchCounts = Object.create(null);
// 预先为 pools 里的带编码 MAC key 也建直查映射，免去每次 decodeURIComponent
const fastPools = Object.create(null);
for (const k in pools) {
  fastPools[k] = pools[k];
  const ci = k.indexOf(':');
  if (ci > 0) {
    const tag = k.slice(0, ci), mac = k.slice(ci + 1);
    fastPools[tag + ':' + encodeURIComponent(mac)] = pools[k];
    fastPools[tag + ':' + encodeURIComponent(mac.toUpperCase())] = pools[k];
  }
}
globalThis.fetch = async url => {
  const s = String(url);
  let ti = s.indexOf('_tag='), tag = 'other';
  if (ti >= 0) {
    ti += 5;
    const te = s.indexOf('&', ti);
    tag = te < 0 ? s.slice(ti) : s.slice(ti, te);
  }
  fetchCounts[tag] = (fetchCounts[tag] || 0) + 1;
  let k = tag;
  const mi = s.indexOf('MACAddress=');
  if (mi >= 0) {
    const ms = mi + 11, me = s.indexOf('&', ms);
    const rawM = me < 0 ? s.slice(ms) : s.slice(ms, me);
    const ck = tag + ':' + rawM;
    if (fastPools[ck]) k = ck;
    else {
      const dec = tag + ':' + decodeURIComponent(rawM).toLowerCase();
      if (fastPools[dec]) k = dec;
    }
  }
  const arr = fastPools[k];
  const text = arr ? arr[simTick % arr.length] : '';
  return { ok: !!arr, status: arr ? 200 : 404, text: async () => text, json: async () => JSON.parse(text) };
};

function flushRAF() {
  while (rafMap.size) {
    const entries = [...rafMap.values()];
    rafMap.clear();
    for (const cb of entries) cb(simNow);
  }
}

const code = fs.readFileSync(targetFile, 'utf8');
vm.runInThisContext(code, { filename: 'new.user.js' });

window.gegeTogglePanel(true);
for (let k = 0; k < 25; k++) { simNow += 100; await new Promise(r => realSetTimeout(r, 2)); flushRAF(); }

const rSDTimer = timers.find(t => t.type === 'interval' && t.fn.name === 'rSD');
const fPPTimer = timers.find(t => t.type === 'interval' && t.fn.name === 'fPP');
const fWCTimer = timers.find(t => t.type === 'interval' && t.fn.name === 'fWC');
const lanTimer = timers.find(t => t.type === 'interval' && t.ms === 6000);

// 预热 8005 帧填满总速率图（同时让累计流量进入真实 MiB/GiB 量级）
for (let i = 0; i < 8005; i++) {
  simTick = i;
  simNow += 3000;
  if ((i & 1) === 0 && lanTimer) await lanTimer.fn();
  await rSDTimer.fn();
  flushRAF();
}

let session, post;
if (doProfile) {
  session = new inspector.Session();
  session.connect();
  post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, d) => e ? rej(e) : res(d)));
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 100 });
  await post('Profiler.start');
}

const t0 = origPerf.now();
for (let i = 0; i < TICKS; i++) {
  simTick = i;
  if ((i & 1) === 0 && lanTimer) await lanTimer.fn();
  simNow += 1000;
  if (fPPTimer) await fPPTimer.fn();
  simNow += 1000;
  if (fPPTimer) await fPPTimer.fn();
  simNow += 1000;
  await rSDTimer.fn();
  if (fPPTimer) await fPPTimer.fn();
  if (fWCTimer && (i % 3 === 0)) await fWCTimer.fn();
  flushRAF();
}
const elapsed = origPerf.now() - t0;

// 确定性 DOM + 看板 + 全部卡片文本指纹（防静默算术偏差）
const bd = document.getElementById('zte-geek-board');
const ol = document.getElementById('gege-global-overlay');
const snapText = (bd ? bd.textContent : '') + '|' + (ol ? ol.textContent : '');
let h = 2166136261;
for (let i = 0; i < snapText.length; i++) { h ^= snapText.charCodeAt(i); h = Math.imul(h, 16777619); }
const hashHex = (h >>> 0).toString(16).padStart(8, '0');

console.log(`真实 HAR 全量实跑完成：${TICKS} 个主周期（等价 ${(TICKS * 3 / 3600).toFixed(1)} 小时真实运行，视口可见=${allVisible ? 'all' : visCap}）共耗时 ${elapsed.toFixed(2)} ms（每主周期 ${(elapsed / TICKS).toFixed(4)} ms）`);
console.log(`RESULT ms=${elapsed.toFixed(2)} devs=${window.gegeRenderedMacs.size} errs=${errs} hash=${hashHex} len=${snapText.length}`);
console.log('接口调用次数:', JSON.stringify(fetchCounts));

if (doProfile) {
  const { profile } = await post('Profiler.stop');
  session.disconnect();
  const nodeMap = new Map(), parentMap = new Map();
  for (const n of profile.nodes) {
    nodeMap.set(n.id, n);
    if (n.children) for (const c of n.children) parentMap.set(c, n.id);
  }
  const selfHits = new Map(), totalHits = new Map();
  let totalSamples = 0, scriptSelf = 0;
  for (const id of profile.samples || []) {
    totalSamples++;
    const cf = nodeMap.get(id).callFrame;
    const key = `${cf.url === 'new.user.js' ? '[脚本]' : (cf.url || '[V8/内建]')} ${cf.functionName || '(匿名)'}:${cf.lineNumber + 1}`;
    selfHits.set(key, (selfHits.get(key) || 0) + 1);
    if (cf.url === 'new.user.js') scriptSelf++;
    const seen = new Set();
    let cur = id;
    while (cur !== undefined) {
      const ccf = nodeMap.get(cur).callFrame;
      const ck = `${ccf.url === 'new.user.js' ? '[脚本]' : (ccf.url || '[V8/内建]')} ${ccf.functionName || '(匿名)'}:${ccf.lineNumber + 1}`;
      if (!seen.has(ck)) { seen.add(ck); totalHits.set(ck, (totalHits.get(ck) || 0) + 1); }
      cur = parentMap.get(cur);
    }
  }
  console.log(`\n采样点总数: ${totalSamples} | 脚本自身占比: ${(scriptSelf * 100 / Math.max(1, totalSamples)).toFixed(1)}%`);
  console.log('=== [new.user.js 自身函数 Self Time 排行] ===');
  [...selfHits.entries()].filter(([k]) => k.startsWith('[脚本]')).sort((a, b) => b[1] - a[1]).slice(0, 15).forEach(([k, v], i) => {
    console.log(`${String(i + 1).padStart(2)}. 占脚本 ${(v * 100 / Math.max(1, scriptSelf)).toFixed(2).padStart(6)}% | 占总 ${(v * 100 / totalSamples).toFixed(2).padStart(5)}% (${(elapsed * v / totalSamples).toFixed(1).padStart(5)} ms)  ${k}`);
  });
}
process.exit(0);