import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 对两个脚本版本执行多轮交替全链路真实 HAR 压测（含 CPU 预热、配对中位数与确定性哈希等价校验）
// 用法：node ab_full_har.mjs [router.har|pools.json] <before.user.js> <after.user.js> [rounds=9] [ticks=5000] [--all-visible]

const __dir = path.dirname(fileURLToPath(import.meta.url));
const profiler = path.join(__dir, 'profile_real_har.mjs');
const rawArgs = process.argv.slice(2);
const extraFlags = rawArgs.filter(a => a.startsWith('--'));
const pos = rawArgs.filter(a => !a.startsWith('--'));
const hasPool = pos[0] && !/\.user\.js$/i.test(pos[0]);
const poolArg = hasPool ? [pos[0]] : [];
const [beforePath, afterPath, roundsArg, ticksArg] = hasPool ? pos.slice(1) : pos;
if (!beforePath || !afterPath) {
  console.error('用法：node ab_full_har.mjs [router.har|pools.json] <before.user.js> <after.user.js> [rounds=9] [ticks=5000] [--all-visible]');
  process.exit(1);
}
const ROUNDS = Math.max(1, parseInt(roundsArg || '9', 10) || 9);
const TICKS = Math.max(100, parseInt(ticksArg || '5000', 10) || 5000);

function runOnce(scriptPath, extra = []) {
  const out = execFileSync(process.execPath, [profiler, ...poolArg, scriptPath, `--ticks=${TICKS}`, ...extraFlags, ...extra], { encoding: 'utf8' });
  const m = out.match(/RESULT ms=([\d.]+) devs=(\d+) errs=(\d+) hash=([0-9a-f]+) len=(\d+)/);
  if (!m) throw new Error('Parse failed:\n' + out);
  return { ms: parseFloat(m[1]), devs: +m[2], errs: +m[3], hash: m[4], len: +m[5], out };
}

// 预热 CPU 频段
runOnce(beforePath, ['--ticks=1500']);

const tBefore = [], tAfter = [], ratios = [];
let eq = true, errsB = 0, errsA = 0, hashB = '', hashA = '', lastAfterOut = '';

for (let r = 0; r < ROUNDS; r++) {
  let a, b;
  const profFlag = r === ROUNDS - 1 ? ['--profile'] : [];
  if ((r & 1) === 0) {
    a = runOnce(beforePath);
    b = runOnce(afterPath, profFlag);
  } else {
    b = runOnce(afterPath, profFlag);
    a = runOnce(beforePath);
  }
  tBefore.push(a.ms); tAfter.push(b.ms);
  ratios.push((b.ms - a.ms) / a.ms * 100);
  errsB += a.errs; errsA += b.errs;
  hashB = a.hash; hashA = b.hash;
  if (r === ROUNDS - 1) lastAfterOut = b.out;
  if (a.hash !== b.hash || a.devs !== b.devs || a.len !== b.len) eq = false;
  console.log(`轮次 ${r + 1}: 优化前 ${a.ms.toFixed(1)}ms (hash=${a.hash}) | 优化后 ${b.ms.toFixed(1)}ms (hash=${b.hash}) | 差 ${((b.ms - a.ms) / a.ms * 100).toFixed(2)}%`);
}

const stat = arr => {
  const s = [...arr].sort((x, y) => x - y);
  return { mid: s[s.length >> 1], iqr: s[Math.floor(s.length * 0.75)] - s[Math.floor(s.length * 0.25)], min: s[0], max: s[s.length - 1] };
};
const sB = stat(tBefore), sA = stat(tAfter), sR = stat(ratios);
const wins = ratios.filter(x => x <= 0).length;

console.log(`\n=== ${ROUNDS} 轮交替全量 ${TICKS} 周期真实 HAR 压测汇总 ===`);
console.log(`优化前中位数: ${sB.mid.toFixed(1)}ms (IQR ±${sB.iqr.toFixed(1)}ms, min=${sB.min.toFixed(1)}ms)`);
console.log(`优化后中位数: ${sA.mid.toFixed(1)}ms (IQR ±${sA.iqr.toFixed(1)}ms, min=${sA.min.toFixed(1)}ms)`);
console.log(`配对中位变化: ${sR.mid >= 0 ? '+' : ''}${sR.mid.toFixed(2)}% (胜 ${wins}/${ROUNDS})`);
console.log(`等价断言校验: eq=${eq} (before=${hashB}, after=${hashA}) | errs=${errsB}/${errsA}`);
console.log('\n--- 优化后完整 V8 CPU Profile 热点 ---\n' + lastAfterOut);