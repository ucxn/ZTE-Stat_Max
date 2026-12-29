import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import inspector from 'node:inspector';
import { fileURLToPath } from 'node:url';

// 脱离浏览器回放真实路由器 HAR / 脱敏提取池，采集 5000 主周期耗时与 V8 CPU 热点
// 用法：node .github/profile_real_har.mjs [router.har|pools.json=默认内置脱敏池] [scriptPath=new.user.js]

const __dir = path.dirname(fileURLToPath(import.meta.url));
const defaultPool = path.join(__dir, 'zte_har_sanitized_pools.json');
const arg1 = process.argv[2];
const isScriptArg = arg1 && /\.user\.js$/i.test(arg1);
const inputPath = (!isScriptArg && arg1) || process.env.ZTE_HAR_PATH || (fs.existsSync(defaultPool) ? defaultPool : '');
if (!inputPath) {
  console.error('用法：node .github/profile_real_har.mjs [router.har|pools.json] [scriptPath]');
  process.exit(1);
}
const targetFile = isScriptArg ? path.resolve(arg1) : (process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(__dir, '../new.user.js'));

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
let rafQueue = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
globalThis.document = document;
globalThis.devicePixelRatio = 1;
globalThis.location = { href: 'http://192.168.1.1/', hostname: '192.168.1.1', pathname: '/' };
globalThis.XMLHttpRequest = class { open() {} send() {} };
globalThis.MutationObserver = class { observe() {} disconnect() {} };
globalThis.IntersectionObserver = class {
  constructor(cb) { this.cb = cb; }
  observe(target) { this.cb([{ target, isIntersecting: true }]); }
  disconnect() {}
};
globalThis.requestAnimationFrame = cb => { rafQueue.push(cb); return rafQueue.length; };
globalThis.cancelAnimationFrame = () => {};
const gmStore = Object.create(null);
globalThis.GM_getValue = (k, d) => (k in gmStore ? gmStore[k] : d);
globalThis.GM_setValue = (k, v) => { gmStore[k] = v; };
globalThis.GM_info = { script: { version: '6.x' } };
globalThis.setInterval = (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, type: 'interval' }); return id; };
globalThis.clearInterval = () => {};
globalThis.setTimeout = (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, type: 'timeout' }); return id; };
globalThis.clearTimeout = () => {};

let simTick = 0;
const fetchCounts = Object.create(null);
globalThis.fetch = async url => {
  const u = new URL(String(url), 'http://192.168.1.1/');
  const tag = u.searchParams.get('_tag') || 'other';
  const mac = u.searchParams.get('MACAddress');
  fetchCounts[tag] = (fetchCounts[tag] || 0) + 1;
  const k = mac && pools[tag + ':' + mac.toLowerCase()] ? (tag + ':' + mac.toLowerCase()) : tag;
  const arr = pools[k];
  const text = arr ? arr[simTick % arr.length] : '';
  return { ok: !!arr, status: arr ? 200 : 404, text: async () => text, json: async () => JSON.parse(text) };
};

function flushRAF() {
  while (rafQueue.length) {
    const q = rafQueue; rafQueue = [];
    for (const cb of q) cb(performance.now());
  }
}

const code = fs.readFileSync(targetFile, 'utf8');
vm.runInThisContext(code, { filename: 'new.user.js' });

window.gegeTogglePanel(true);
for (let k = 0; k < 25; k++) { await new Promise(r => realSetTimeout(r, 5)); flushRAF(); }

const rSDTimer = timers.find(t => t.type === 'interval' && t.fn.name === 'rSD');
const fPPTimer = timers.find(t => t.type === 'interval' && t.fn.name === 'fPP');
const fWCTimer = timers.find(t => t.type === 'interval' && t.fn.name === 'fWC');
const lanTimer = timers.find(t => t.type === 'interval' && t.ms === 6000);
console.log('真实 HAR 初始化成功 | 设备数:', window.gegeRenderedMacs.size, '| 捕获循环:', timers.filter(t => t.type === 'interval').map(t => `${t.fn.name || 'anon'}(${t.ms}ms)`).join(', '));

// 预热 8005 帧填满总速率图
for (let i = 0; i < 8005; i++) {
  simTick = i;
  if ((i & 1) === 0 && lanTimer) await lanTimer.fn();
  await rSDTimer.fn();
  flushRAF();
}

// 正式采集：按真实比例（每 3 秒：1 次 rSD + 3 次 fPP + 0.5 次 eBET + 0.3 次 fWC）跑 5000 个主周期
const session = new inspector.Session();
session.connect();
const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, d) => e ? rej(e) : res(d)));
await post('Profiler.enable');
await post('Profiler.setSamplingInterval', { interval: 100 });
await post('Profiler.start');

const TICKS = 5000;
const t0 = performance.now();
for (let i = 0; i < TICKS; i++) {
  simTick = i;
  if ((i & 1) === 0 && lanTimer) await lanTimer.fn();
  await rSDTimer.fn();
  if (fPPTimer) { await fPPTimer.fn(); await fPPTimer.fn(); await fPPTimer.fn(); }
  if (fWCTimer && (i % 3 === 0)) await fWCTimer.fn();
  flushRAF();
}
const elapsed = performance.now() - t0;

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

console.log(`\n真实 HAR 全量实跑完成：${TICKS} 个主周期（等价 ${(TICKS * 3 / 3600).toFixed(1)} 小时真实运行）共耗时 ${elapsed.toFixed(1)} ms（每主周期 ${(elapsed / TICKS).toFixed(3)} ms），采样点 ${totalSamples}`);
console.log('接口调用次数:', fetchCounts);
console.log('\n=== [new.user.js 自身函数 Self Time 排行] ===');
[...selfHits.entries()].filter(([k]) => k.startsWith('[脚本]')).sort((a, b) => b[1] - a[1]).slice(0, 18).forEach(([k, v], i) => {
  console.log(`${String(i + 1).padStart(2)}. 占脚本 ${(v * 100 / Math.max(1, scriptSelf)).toFixed(2).padStart(6)}% | 占总 ${(v * 100 / totalSamples).toFixed(2).padStart(5)}% (${(elapsed * v / totalSamples).toFixed(1).padStart(6)} ms)  ${k}`);
});
console.log('\n=== [new.user.js 自身函数 Total Time（含子调用）排行] ===');
[...totalHits.entries()].filter(([k]) => k.startsWith('[脚本]')).sort((a, b) => b[1] - a[1]).slice(0, 15).forEach(([k, v], i) => {
  console.log(`${String(i + 1).padStart(2)}. 含子调用 ${(v * 100 / totalSamples).toFixed(2).padStart(6)}% (${(elapsed * v / totalSamples).toFixed(1).padStart(6)} ms)  ${k}`);
});
process.exit(0);