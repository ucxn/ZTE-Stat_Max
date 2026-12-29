import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 对两个脚本版本执行多轮交替全链路压测（抗后台软件抖动）
// 用法：node .github/ab_full_har.mjs [router.har|pools.json] <before.user.js> <after.user.js> [rounds=7]

const __dir = path.dirname(fileURLToPath(import.meta.url));
const profiler = path.join(__dir, 'profile_real_har.mjs');
const defaultPool = path.join(__dir, 'zte_har_sanitized_pools.json');
const args = process.argv.slice(2);
const useDefault = args[0] && /\.user\.js$/i.test(args[0]);
const [harPath, beforePath, afterPath, roundsArg] = useDefault ? [defaultPool, args[0], args[1], args[2]] : args;
if (!harPath || !beforePath || !afterPath) {
  console.error('用法：node .github/ab_full_har.mjs [router.har|pools.json] <before.user.js> <after.user.js> [rounds=7]');
  process.exit(1);
}
const rounds = Math.max(1, parseInt(roundsArg || '7', 10) || 7);

function runOnce(scriptPath) {
  const out = execFileSync(process.execPath, [profiler, harPath, scriptPath], { encoding: 'utf8' });
  const m = out.match(/共耗时\s*([\d.]+)\s*ms/);
  if (!m) throw new Error('Parse failed:\n' + out);
  return { ms: parseFloat(m[1]), out };
}

const tBefore = [], tAfter = [];
let lastAfterOut = '';
for (let r = 0; r < rounds; r++) {
  if ((r & 1) === 0) {
    const a = runOnce(beforePath); tBefore.push(a.ms);
    const b = runOnce(afterPath); tAfter.push(b.ms); lastAfterOut = b.out;
    console.log(`轮次 ${r + 1}: 改动前 ${a.ms.toFixed(1)}ms | 改动后 ${b.ms.toFixed(1)}ms`);
  } else {
    const b = runOnce(afterPath); tAfter.push(b.ms); lastAfterOut = b.out;
    const a = runOnce(beforePath); tBefore.push(a.ms);
    console.log(`轮次 ${r + 1}: 改动前 ${a.ms.toFixed(1)}ms | 改动后 ${b.ms.toFixed(1)}ms`);
  }
}

const stat = arr => {
  const s = [...arr].sort((x, y) => x - y);
  return { mid: s[s.length >> 1], iqr: s[Math.floor(s.length * 0.75)] - s[Math.floor(s.length * 0.25)], min: s[0], max: s[s.length - 1] };
};
const sB = stat(tBefore), sA = stat(tAfter);
const diff = ((sA.mid - sB.mid) / sB.mid) * 100;
console.log(`\n=== ${rounds} 轮交替全量 5,000 周期真实 HAR 压测汇总 ===`);
console.log(`改动前中位数: ${sB.mid.toFixed(1)}ms (IQR ±${sB.iqr.toFixed(1)}ms, min=${sB.min.toFixed(1)}ms)`);
console.log(`改动后中位数: ${sA.mid.toFixed(1)}ms (IQR ±${sA.iqr.toFixed(1)}ms, min=${sA.min.toFixed(1)}ms)`);
console.log(`相对变化: ${diff >= 0 ? '+' : ''}${diff.toFixed(2)}%`);
console.log('\n--- 改动后完整 V8 CPU Profile 热点 ---\n' + lastAfterOut);