import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 零依赖 JS 词法分析 + 块作用域废物变量猎杀器
// 专门揪出：1) 仅读 1 次的一次性搭桥变量（尤其是紧邻下一行用完即弃的 AI 草稿纸）
//          2) 声明后紧接着直接 return 的中转变量
//          3) 函数/循环内反复 new Set/Map 堆分配、从未重赋值的 let、热循环跨 window. 访问、globalThis 未用解构
// 自动排除：顶层外提常量（深度 <= 1）、循环不变量（声明在循环外、在循环体内被读）、被重新赋值的状态/累加变量、for-of/for-in 迭代变量、解构与对象字面量属性键

const __dir = path.dirname(fileURLToPath(import.meta.url));
const filePath = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dir, '../new.user.js');
const src = fs.readFileSync(filePath, 'utf8');
const lines = src.split(/\r?\n/);

// ---- 1. 精准词法分析（跳过注释/字符串/模板字面量静态段/正则字面量） ----
const tokens = []; // { type: 'id'|'kw'|'punc'|'lit', val, line, pos }
const KW = new Set(['const','let','var','function','return','if','else','for','while','do','switch','case','break','continue','try','catch','finally','throw','new','typeof','void','delete','in','of','async','await','class','extends','true','false','null','this','super']);
const REGEX_PREV = new Set(['(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>', '=>', 'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'await']);

let i = 0, line = 1;
const n = src.length;
const tplStack = []; // 记录模板字符串 ${...} 的花括号嵌套深度

function isIdStart(c) { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127; }
function isIdPart(c) { return isIdStart(c) || (c >= 48 && c <= 57); }

while (i < n) {
  const c = src.charCodeAt(i);
  if (c === 10) { line++; i++; continue; }
  if (c <= 32) { i++; continue; }
  // 行注释
  if (c === 47 && src.charCodeAt(i + 1) === 47) {
    while (i < n && src.charCodeAt(i) !== 10) i++;
    continue;
  }
  // 块注释
  if (c === 47 && src.charCodeAt(i + 1) === 42) {
    i += 2;
    while (i < n && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) {
      if (src.charCodeAt(i) === 10) line++;
      i++;
    }
    i += 2; continue;
  }
  // 单/双引号字符串
  if (c === 34 || c === 39) {
    const q = c, startLine = line; i++;
    while (i < n && src.charCodeAt(i) !== q) {
      if (src.charCodeAt(i) === 92) { if (src.charCodeAt(i + 1) === 10) line++; i += 2; continue; }
      if (src.charCodeAt(i) === 10) line++;
      i++;
    }
    i++;
    tokens.push({ type: 'lit', val: 'STR', line: startLine });
    continue;
  }
  // 模板字符串
  if (c === 96) {
    const startLine = line; i++;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if (ch === 92) { if (src.charCodeAt(i + 1) === 10) line++; i += 2; continue; }
      if (ch === 10) { line++; i++; continue; }
      if (ch === 96) { i++; tokens.push({ type: 'lit', val: 'TPL', line: startLine }); break; }
      if (ch === 36 && src.charCodeAt(i + 1) === 123) { // ${
        i += 2;
        tplStack.push(0);
        tokens.push({ type: 'punc', val: '${', line });
        break;
      }
      i++;
    }
    continue;
  }
  // 从 ${...} 回到模板字符串
  if (c === 125 && tplStack.length > 0 && tplStack[tplStack.length - 1] === 0) {
    tplStack.pop();
    tokens.push({ type: 'punc', val: '}$', line });
    i++;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if (ch === 92) { if (src.charCodeAt(i + 1) === 10) line++; i += 2; continue; }
      if (ch === 10) { line++; i++; continue; }
      if (ch === 96) { i++; tokens.push({ type: 'lit', val: 'TPL', line }); break; }
      if (ch === 36 && src.charCodeAt(i + 1) === 123) {
        i += 2; tplStack.push(0); tokens.push({ type: 'punc', val: '${', line }); break;
      }
      i++;
    }
    continue;
  }
  // 正则字面量判断
  if (c === 47) {
    const prev = tokens[tokens.length - 1];
    if (!prev || prev.val === '${' || REGEX_PREV.has(prev.val)) {
      const startLine = line; i++;
      let inClass = false;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 92) { i += 2; continue; }
        if (ch === 91) inClass = true;
        else if (ch === 93) inClass = false;
        else if (ch === 47 && !inClass) { i++; break; }
        else if (ch === 10) { line++; break; }
        i++;
      }
      while (i < n && isIdStart(src.charCodeAt(i))) i++;
      tokens.push({ type: 'lit', val: 'REG', line: startLine });
      continue;
    }
  }
  // 数字
  if ((c >= 48 && c <= 57) || (c === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
    const startLine = line; i++;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 46 || ch === 95) i++;
      else if ((ch === 43 || ch === 45) && (src.charCodeAt(i - 1) === 101 || src.charCodeAt(i - 1) === 69)) i++;
      else break;
    }
    tokens.push({ type: 'lit', val: 'NUM', line: startLine });
    continue;
  }
  // 标识符 / 关键字
  if (isIdStart(c)) {
    const start = i; i++;
    while (i < n && isIdPart(src.charCodeAt(i))) i++;
    const val = src.slice(start, i);
    tokens.push({ type: KW.has(val) ? 'kw' : 'id', val, line });
    continue;
  }
  // 多字符操作符
  const s3 = src.slice(i, i + 3), s2 = src.slice(i, i + 2);
  if (['===','!==','>>>','&&=','||=','??=','...','<<=','>>=','**='].includes(s3)) {
    tokens.push({ type: 'punc', val: s3, line }); i += 3; continue;
  }
  if (['==','!=','<=','>=','=>','&&','||','??','++','--','+=','-=','*=','/=','%=','&=','|=','^=','<<','>>','?.','**'].includes(s2)) {
    tokens.push({ type: 'punc', val: s2, line }); i += 2; continue;
  }
  const ch = src[i++];
  if (tplStack.length > 0) {
    if (ch === '{') tplStack[tplStack.length - 1]++;
    else if (ch === '}') tplStack[tplStack.length - 1]--;
  }
  tokens.push({ type: 'punc', val: ch, line });
}

// ---- 2. 块作用域建树与变量声明/读写追踪 ----
let scopeId = 0;
const allDecls = [];
const hotWinHits = [];
const assignSetHits = [];
const scopes = [{ id: scopeId++, parent: null, depth: 0, isLoop: false, vars: new Map() }];
let curScope = scopes[0];
let loopDepth = 0;
const braceStack = []; // { isScope, isLoop }

function lookupVar(name) {
  let sc = curScope;
  while (sc) {
    if (sc.vars.has(name)) return sc.vars.get(name);
    sc = sc.parent;
  }
  return null;
}

const ASSIGN_OPS = new Set(['=','+=','-=','*=','/=','%=','&=','|=','^=','<<=','>>=','>>>=','&&=','||=','??=','**=']);
let declMode = null; // 'const' | 'let' | 'var' | null
let declParenDepth = 0;
let declBraceDepth = 0;
let declBracketDepth = 0;
let inDestruct = false;
let pendingLoop = false;
let inForHeader = false;
let forParen = 0;

for (let t = 0; t < tokens.length; t++) {
  const tok = tokens[t];
  const prev = tokens[t - 1];
  const next = tokens[t + 1];

  if (tok.val === 'for' || tok.val === 'while' || tok.val === 'do') {
    pendingLoop = true;
    if (tok.val === 'for') { inForHeader = true; forParen = 0; }
  } else if (tok.type === 'id' && prev && prev.val === '.' && next && next.val === '(' &&
    ['forEach','map','filter','some','every','reduce','find','findIndex'].includes(tok.val)) {
    pendingLoop = true; // 回调迭代体视为循环作用域，免误报循环外提的 Set/Map
  }
  if (inForHeader) {
    if (tok.val === '(') forParen++;
    else if (tok.val === ')') { forParen--; if (forParen === 0) inForHeader = false; }
  }

  // 进出块作用域（区分函数/控制流块 vs 对象字面量）
  if (tok.val === '{') {
    const isDestructOpen = declMode && declBraceDepth === 0 && declParenDepth === 0 && declBracketDepth === 0 && prev && (prev.val === declMode || prev.val === ',');
    if (isDestructOpen) inDestruct = true;
    const isObjLit = isDestructOpen || (prev && ['=','(','[',',',':','?','return','=>','&&','||','??','??=','...'].includes(prev.val) && prev.val !== '=>');
    if (isObjLit) {
      braceStack.push({ isScope: false, isLoop: false });
      if (declMode) declBraceDepth++;
    } else {
      const isLoop = pendingLoop;
      pendingLoop = false;
      if (isLoop) loopDepth++;
      const ns = { id: scopeId++, parent: curScope, depth: curScope.depth + 1, isLoop, vars: new Map() };
      scopes.push(ns);
      curScope = ns;
      braceStack.push({ isScope: true, isLoop });
      if (declMode) declBraceDepth++;
    }
    continue;
  }
  if (tok.val === '}') {
    const top = braceStack.pop();
    if (declMode && declBraceDepth > 0) { declBraceDepth--; if (declBraceDepth === 0) inDestruct = false; }
    if (top?.isScope) {
      if (top.isLoop) loopDepth--;
      curScope = curScope.parent || scopes[0];
    }
    continue;
  }

  if (declMode) {
    if (tok.val === '(') declParenDepth++;
    else if (tok.val === ')') { declParenDepth--; if (declParenDepth < 0) { declMode = null; declParenDepth = 0; } }
    else if (tok.val === '[') declBracketDepth++;
    else if (tok.val === ']') declBracketDepth--;
    else if (tok.val === ';' && declParenDepth === 0 && declBraceDepth === 0 && declBracketDepth === 0) {
      declMode = null; continue;
    }
  }

  // 识别声明开头
  if ((tok.val === 'const' || tok.val === 'let' || tok.val === 'var') && (!prev || prev.val !== '.')) {
    declMode = tok.val;
    declParenDepth = declBraceDepth = declBracketDepth = 0;
    continue;
  }

  // 声明中的变量名（含顶层与局部解构 const { a, b } = ...；排除 for-in/for-of 迭代变量与对象字面量）
  if (declMode && declParenDepth === 0 && declBracketDepth === 0 && tok.type === 'id' && prev &&
      ((declBraceDepth === 0 && (prev.val === declMode || prev.val === ',')) ||
       (inDestruct && declBraceDepth === 1 && curScope.depth >= 2 && (prev.val === '{' || prev.val === ',' || prev.val === ':') && (!next || next.val === ',' || next.val === '}' || next.val === '=')))) {
    const isForIter = inForHeader && next && (next.val === 'of' || next.val === 'in' || next.val === ';');
    const isDestructKey = declBraceDepth === 1 && next && next.val === ':';
    if (!isForIter && !isDestructKey) {
      // 简单嗅探初始化表达式是否含 new / async / function / => / document.createElement / fetch / await
      let initTokens = [], pD = 0, bD = 0, kD = 0;
      if (next && next.val === '=') {
        for (let j = t + 2; j < tokens.length; j++) {
          const jt = tokens[j];
          if (pD === 0 && bD === 0 && kD === 0 && (jt.val === ',' || jt.val === ';' || jt.val === ')')) break;
          if (jt.val === '(') pD++; else if (jt.val === ')') pD--;
          else if (jt.val === '{') bD++; else if (jt.val === '}') bD--;
          else if (jt.val === '[') kD++; else if (jt.val === ']') kD--;
          initTokens.push(jt.val);
        }
      }
      const rec = {
        name: tok.val, kind: declMode, line: tok.line, scopeDepth: curScope.depth,
        declLoopDepth: loopDepth, reads: 0, writes: 0, readLines: [], readInDeeperLoop: false,
        hasInit: !!(next && next.val === '='), inForHeader,
        mutatedProp: false, initSummary: initTokens.slice(0, 12).join(' '),
        isFn: initTokens.includes('=>') || initTokens.includes('function'),
        hasAwait: initTokens.includes('await'),
        hasCall: initTokens.includes('('),
        hasSideEffect: initTokens.some(v => ['await','fetch','createElement','appendChild','insertBefore','new','push','splice','pop','shift'].includes(v)),
        isReturnNext: false,
      };
      curScope.vars.set(tok.val, rec);
      allDecls.push(rec);
    }
    continue;
  }

  // 热循环/函数体内检测：[HOT-WIN] window.xxx 访问 & 非声明处的 = new Set/Map(...) 分配
  if (tok.type === 'id' && tok.val === 'window' && next && next.val === '.' && tokens[t + 2]?.type === 'id' && loopDepth >= 1) {
    hotWinHits.push({ line: tok.line, prop: tokens[t + 2].val });
  }
  if (tok.val === '=' && next && next.val === 'new' && (tokens[t + 2]?.val === 'Set' || tokens[t + 2]?.val === 'Map') && curScope.depth >= 2 && !declMode) {
    assignSetHits.push({ line: tok.line, kind: tokens[t + 2].val });
  }

  // 记录标识符引用（排除属性访问 .prop、对象字面量键 key:）
  if (tok.type === 'id') {
    if (prev && (prev.val === '.' || prev.val === '?.')) continue;
    if (next && next.val === ':' && prev && (prev.val === '{' || prev.val === ',')) continue;
    const rec = lookupVar(tok.val);
    if (!rec) continue;
    if (next && (ASSIGN_OPS.has(next.val) || next.val === '++' || next.val === '--') || prev && (prev.val === '++' || prev.val === '--')) {
      rec.writes++;
      // 复合赋值如 += 也算读
      if (next && next.val !== '=') { rec.reads++; rec.readLines.push(tok.line); }
    } else {
      rec.reads++;
      rec.readLines.push(tok.line);
      if (loopDepth > rec.declLoopDepth) rec.readInDeeperLoop = true;
      if (next && (next.val === '.' || next.val === '[')) {
        // 检查是否对对象属性做了写操作（如 a.href = ...; a.click()）
        let k = t + 1;
        while (k < tokens.length && (tokens[k].val === '.' || tokens[k].type === 'id' || tokens[k].val === '[' || tokens[k].val === ']')) k++;
        if (tokens[k] && (ASSIGN_OPS.has(tokens[k].val) || tokens[k].val === '(')) rec.mutatedProp = true;
      }
      if (prev && prev.val === 'return' && (!next || next.val === ';')) rec.isReturnNext = true;
    }
  }
}

// ---- 3. 精准筛出真正可疑的“废物变量” ----
const suspects = [];
for (const d of allDecls) {
  if (d.isFn) continue;                  // 跳过辅助函数
  // 新增盲区规则 S7：全作用域（含顶层）只写不读死变量（例如只被双写从不被读的镜像变量 _lastMeshCnt）
  if (d.reads === 0 && !d.mutatedProp && (d.scopeDepth > 1 || d.writes > 0 || /^_/.test(d.name))) {
    suspects.push({ tier: d.writes > 0 ? 'S7-只写不读死变量' : 'S0-彻底未读死变量', d });
    continue;
  }
  // 新增盲区规则 S8：顶层 `= window.xxx` 低频镜像变量（从未在循环内被读，仅为冷路径搞双写）
  if (d.scopeDepth <= 1) {
    if (/\bwindow \./.test(d.initSummary) && !d.readInDeeperLoop && !d.mutatedProp) {
      suspects.push({ tier: 'S8-低频window镜像变量(非热循环)', d });
    }
    continue;                            // 跳过其余 IIFE 顶层外提常量/全局状态
  }
  // 新增盲区规则 S5：函数内反复 new Set/Map（可模块级复用免 GC，即使在循环外提也会每帧分配）
  if (/\bnew (?:Set|Map)\b/.test(d.initSummary)) {
    suspects.push({ tier: 'S5-函数内反复new Set/Map(可模块级复用)', d });
    continue;
  }
  // 新增盲区规则 S1b：先声明无初值 `let x;` 后仅赋值1次且仅读1次（如 `let r; if (r = +x) a = r;`）
  if (!d.hasInit && !d.inForHeader && d.writes === 1 && d.reads === 1 && !d.readInDeeperLoop) {
    suspects.push({ tier: 'S1-先声明后单次赋读搭桥', d });
    continue;
  }
  if (d.readInDeeperLoop) continue;      // 跳过循环外提的不变量
  if (d.writes > 0) continue;            // 跳过循环累加器/状态量
  if (d.reads === 1) {
    const gap = d.readLines[0] - d.line;
    if (d.isReturnNext) suspects.push({ tier: 'S1-声明即return中转', d });
    else if (gap <= 1) suspects.push({ tier: 'S1-紧邻搭桥(仅用1次)', d });
    else if (!d.hasSideEffect) suspects.push({ tier: 'S2-单次使用无副作用变量', d });
    else suspects.push({ tier: 'S3-单次使用(含调用/DOM,需看顺序)', d });
  } else if (d.reads === 2 && !d.hasCall && !d.hasSideEffect && !d.mutatedProp && (d.readLines[0] === d.line || (d.readLines[1] - d.line) <= 2)) {
    suspects.push({ tier: d.readLines[0] === d.line && (d.readLines[1] - d.line) > 2 ? 'S1c-同句搭桥(共仅读2次)' : 'S4-仅读2次的轻量属性/算式别名', d });
  } else if (d.kind === 'let' && d.hasInit) {
    suspects.push({ tier: 'S6-从未重赋值的let(可改const)', d });
  }
}

console.log(`扫描文件: ${filePath}`);
console.log(`总计声明变量: ${allDecls.length} 个 | 揪出可疑废物/中转变量: ${suspects.length} 个\n`);
for (const tier of ['S0-彻底未读死变量', 'S7-只写不读死变量', 'S8-低频window镜像变量(非热循环)', 'S1-声明即return中转', 'S1-紧邻搭桥(仅用1次)', 'S1-先声明后单次赋读搭桥', 'S1c-同句搭桥(共仅读2次)', 'S2-单次使用无副作用变量', 'S3-单次使用(含调用/DOM,需看顺序)', 'S4-仅读2次的轻量属性/算式别名', 'S5-函数内反复new Set/Map(可模块级复用)', 'S6-从未重赋值的let(可改const)']) {
  const list = suspects.filter(x => x.tier === tier);
  if (!list.length) continue;
  console.log(`=== ${tier} (${list.length} 处) ===`);
  for (const { d } of list) {
    const codeLine = (lines[d.line - 1] || '').trim().slice(0, 110);
    console.log(`  L${String(d.line).padEnd(4)} → 读于L${d.readLines.join(',') || '-'} | ${d.kind} ${d.name} = ${d.initSummary.slice(0, 45)}`);
    console.log(`        原行: ${codeLine}`);
  }
  console.log();
}

// ---- 4. 合并自 v2：循环内 window. 代理访问、非声明 = new Set/Map、globalThis 解构审计 ----
if (assignSetHits.length) {
  console.log(`=== S5b-非声明赋值 = new Set/Map (${assignSetHits.length} 处) ===`);
  for (const h of assignSetHits) console.log(`  L${String(h.line).padEnd(4)} | = new ${h.kind} | ${(lines[h.line - 1] || '').trim().slice(0, 100)}`);
  console.log();
}
if (hotWinHits.length) {
  console.log(`=== [HOT-WIN] 循环体内跨 window. 代理访问 (${hotWinHits.length} 处) ===`);
  for (const h of hotWinHits) console.log(`  L${String(h.line).padEnd(4)} | window.${h.prop} | ${(lines[h.line - 1] || '').trim().slice(0, 100)}`);
  console.log();
}
const gm = src.match(/const\s*\{([^}]+)\}\s*=\s*globalThis/);
if (gm) {
  const destructured = gm[1].split(',').map(s => s.trim()).filter(Boolean);
  const idCounts = new Map();
  for (let t = 0; t < tokens.length; t++) {
    const tk = tokens[t];
    if (tk.type !== 'id' || (tokens[t - 1] && (tokens[t - 1].val === '.' || tokens[t - 1].val === '?.'))) continue;
    idCounts.set(tk.val, (idCounts.get(tk.val) || 0) + 1);
  }
  const unusedG = destructured.filter(sym => (idCounts.get(sym) || 0) <= 1);
  if (unusedG.length) console.log(`=== [GLOBAL-UNUSED] globalThis 多余解构 (${unusedG.length}) ===\n  ${unusedG.join(', ')}\n`);
}