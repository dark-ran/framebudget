// 창 여러 개가 GPU 프로세스를 나눠 쓸 때의 FPS·CPU를 잽니다(실제 화면, GPU 필요).
// 사용법: node bench/contention.mjs <chrome> <설정> [--reps 3]
//   alone-css, alone-css-noglow, alone-canvas, alone-canvas500, alone-webgl
//       장면 하나만 띄워, 그 창의 rAF와 GPU 프로세스 메인 스레드 사용률
//   four-none, four-mixed, four-focus
//       CSS·Canvas·WebGL 창과 "게임" 창(localhost WebGL)을 나란히. 게임 창에 포커스.
//       mixed는 127.0.0.1만 15FPS, focus는 보고 있는 창 우선(나머지 15FPS)
//   max-css-0, max-css-15, max-canvas-0, ... max-webgl-15
//       최대화 창 하나, 제한 없음/15FPS. Chromium 전체 CPU와 깨어남(문맥 전환) 횟수
//   video-off, video-on
//       30FPS 영상만 재생하는 창에 포커스, 옆에 WebGL 창 둘. 보고 있는 창 우선 끔/켬.
//       영상 창을 "밀린 창"으로 잘못 보고 옆 창을 낮추는지 --seconds(기본 70)초 동안 1초 단위로 봅니다.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFileSync, readdirSync, mkdtempSync, rmSync, readlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const argv = process.argv.slice(2);
const [exe, config] = argv;
const REPS = argv.includes('--reps') ? Number(argv[argv.indexOf('--reps') + 1]) : 3;
// video-* 설정에서 옆 창을 지켜보는 시간(초)
const SECONDS = argv.includes('--seconds') ? Number(argv[argv.indexOf('--seconds') + 1]) : 70;
if (!exe || !config) { console.error('사용법: node bench/contention.mjs <chrome> <설정> [--reps 3]'); process.exit(2); }
const here = dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 같은 실행 파일로 띄운 브라우저가 이미 돌고 있으면(예: 오류로 끝난 이전 측정이 남긴 것)
// 그 부하가 측정에 섞이므로 시작하지 않습니다.
{
  const {realpathSync} = await import('node:fs');
  const me = realpathSync(exe);
  const left = readdirSync('/proc').filter(d => /^\d+$/.test(d)).filter(d => {
    try { return realpathSync(`/proc/${d}/exe`) === me; } catch { return false; }
  });
  if (left.length) { console.error(`이미 실행 중인 측정 대상 브라우저가 있습니다(PID ${left.join(' ')}). 종료한 뒤 다시 실행하세요.`); process.exit(3); }
}
// 오류로 끝나더라도 띄운 브라우저는 남기지 않습니다.
const launched = new Set();
process.on('exit', () => { for (const p of launched) try { p.kill('SIGKILL'); } catch {} });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));

const server = createServer((req, res) => {
  const name = req.url.slice(1).split('?')[0];
  if (name === 'index.html') return res.writeHead(200, {'content-type': 'text/html'}).end(readFileSync(join(here, 'index.html')));
  if (name === 'test.webm') return res.writeHead(200, {'content-type': 'video/webm'}).end(readFileSync(join(here, '../chromium/tests/test.webm')));
  // rAF 없이 30FPS 영상만 반복 재생하는 페이지
  if (name === 'video.html') return res.writeHead(200, {'content-type': 'text/html'}).end('<!doctype html><title>video</title><video src=test.webm muted loop autoplay style="width:100%"></video>');
  res.writeHead(404).end();
}).listen(0, '::');
await new Promise(r => server.once('listening', r));
const P = server.address().port;
const scene = (host, s, extra = '') => `http://${host}:${P}/index.html?scene=${s}&hud=0${extra}`;
const NOGLOW = `document.head.insertAdjacentHTML('beforeend','<style>.glow{animation:none!important}</style>')`;

// 설정 → 창 목록(마지막 창이 측정·포커스 대상), 실행 옵션, 창 배치
function plan(c) {
  const four = [scene('127.0.0.1', 'css'), scene('127.0.0.1', 'canvas'), scene('127.0.0.1', 'webgl'), scene('localhost', 'webgl')];
  const alone = {css: [scene('127.0.0.1', 'css')], 'css-noglow': [scene('127.0.0.1', 'css')],
                 canvas: [scene('127.0.0.1', 'canvas')], canvas500: [scene('127.0.0.1', 'canvas', '&particles=500')],
                 webgl: [scene('127.0.0.1', 'webgl')]};
  let m;
  if ((m = c.match(/^alone-(.+)$/))) return {urls: alone[m[1]], flags: [], inject: m[1] === 'css-noglow' ? NOGLOW : null, tile: true};
  if (c === 'four-none') return {urls: four, flags: [], tile: true};
  if (c === 'four-mixed') return {urls: four, flags: ['--framebudget-sites=127.0.0.1=15'], tile: true};
  if (c === 'four-focus') return {urls: four, flags: ['--framebudget-focus-priority-fps=15'], tile: true};
  if ((m = c.match(/^max-(\w+)-(\d+)$/))) return {urls: [scene('127.0.0.1', m[1])], flags: m[2] === '0' ? [] : [`--framebudget-default-fps=${m[2]}`], tile: false};
  if ((m = c.match(/^video-(off|on)$/))) return {urls: [scene('127.0.0.1', 'webgl'), scene('127.0.0.1', 'webgl'), `http://localhost:${P}/video.html`],
                                                 flags: m[1] === 'on' ? ['--framebudget-focus-priority-fps=15'] : [], tile: true, video: true};
  throw new Error(`모르는 설정: ${c}`);
}

// 브라우저 프로세스 트리의 [CPU 틱, 문맥 전환 수], GPU 프로세스 메인 스레드 CPU 틱
function procTree(root) {
  const all = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { const s = readFileSync(`/proc/${d}/stat`, 'utf8'); all.push({pid: +d, ppid: +s.slice(s.lastIndexOf(')') + 2).split(' ')[1]}); } catch {}
  }
  const tree = new Set([root]);
  for (let grew = true; grew;) { grew = false; for (const p of all) if (!tree.has(p.pid) && tree.has(p.ppid)) { tree.add(p.pid); grew = true; } }
  let ticks = 0, switches = 0, gpuMain = 0;
  for (const pid of tree) {
    let gpu = false;
    try { gpu = readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--type=gpu-process'); } catch { continue; }
    let tasks = [];
    try { tasks = readdirSync(`/proc/${pid}/task`); } catch { continue; }
    for (const t of tasks) {
      try {
        const s = readFileSync(`/proc/${pid}/task/${t}/stat`, 'utf8'); const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
        const tk = +f[11] + +f[12]; ticks += tk;
        if (gpu && +t === pid) gpuMain = tk;
        for (const l of readFileSync(`/proc/${pid}/task/${t}/status`, 'utf8').split('\n')) if (l.includes('ctxt_switches')) switches += +l.split(/\s+/)[1];
      } catch {}
    }
  }
  return {ticks, switches, gpuMain};
}

async function once() {
  const p = plan(config);
  const prof = mkdtempSync(join(tmpdir(), 'fb-cont-'));
  const proc = spawn(exe, ['--no-sandbox', '--test-type', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding', '--autoplay-policy=no-user-gesture-required', `--ozone-platform=${process.env.FB_OZONE ?? 'x11'}`,
    '--enable-logging=stderr', '--vmodule=framebudget_tab_helper=1', `--user-data-dir=${prof}`,
    '--remote-debugging-port=0', ...(p.tile ? [] : ['--start-maximized']), ...p.flags, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
  launched.add(proc); proc.once('exit', () => launched.delete(proc));
  let priority = [];
  const t0 = Date.now();
  const ws = new WebSocket(await new Promise((r, j) => { let b = ''; proc.stderr.on('data', d => { b += d; const m = b.match(/DevTools listening on (ws:\/\/\S+)/); if (m) r(m[1]); }); proc.on('exit', c => j(new Error(`종료 ${c}`))); }));
  proc.stderr.on('data', d => String(d).split('\n').filter(l => l.includes('focus priority')).forEach(l => priority.push(`${((Date.now() - t0) / 1000).toFixed(0)}s ${l.replace(/^.*\] FrameBudget: /, '')}`)));
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) pend.get(m.id)?.(m); };
  const send = (method, params = {}, sessionId) => new Promise(r => { pend.set(++id, r); ws.send(JSON.stringify({id, method, params, ...(sessionId && {sessionId})})); });
  const ev = async (e, s) => (await send('Runtime.evaluate', {expression: e, returnByValue: true, awaitPromise: true}, s)).result?.result?.value;
  try {
    const first = (await send('Target.getTargets')).result.targetInfos.find(t => t.type === 'page');
    const sess = [], targets = [];
    for (const [i, url] of p.urls.entries()) {
      const targetId = i === 0 ? first.targetId : (await send('Target.createTarget', {url: 'about:blank', newWindow: true})).result.targetId;
      const {sessionId} = (await send('Target.attachToTarget', {targetId, flatten: true})).result;
      if (p.tile) {
        const {windowId} = (await send('Browser.getWindowForTarget', {targetId})).result;
        await send('Browser.setWindowBounds', {windowId, bounds: {left: (i % 2) * 960, top: Math.floor(i / 2) * 540, width: 960, height: 520}});
      }
      await send('Page.navigate', {url}, sessionId);
      sess.push(sessionId); targets.push(targetId);
    }
    await sleep(3000);
    if (p.inject) for (const s of sess) await ev(p.inject, s);
    await send('Target.activateTarget', {targetId: targets.at(-1)});
    const focused = await ev('document.hasFocus()', sess.at(-1));
    if (p.video) {
      // 옆 창들의 1초 단위 rAF를 70초 동안 기록합니다.
      for (const s of sess.slice(0, -1)) await ev(`window.__c=[];let __n=0;(function f(){__n++;requestAnimationFrame(f)})();setInterval(()=>{__c.push(__n);__n=0},1000);0`, s);
      await sleep(SECONDS * 1000);
      const series = [];
      for (const s of sess.slice(0, -1)) series.push(await ev('window.__c', s));
      return {focused, series, priority};
    }
    await sleep(20000);
    const target = sess.at(-1);
    await ev(`window.__n=0;(function f(){__n++;requestAnimationFrame(f)})();0`, target);
    const a = procTree(proc.pid), n0 = await ev('__n', target), w0 = Date.now();
    await sleep(10000);
    const b = procTree(proc.pid), n1 = await ev('__n', target), sec = (Date.now() - w0) / 1000;
    return {focused, raf: +((n1 - n0) / sec).toFixed(1), gpu_main_pct: Math.round((b.gpuMain - a.gpuMain) / sec),
            chrome_cpu_pct: Math.round((b.ticks - a.ticks) / sec), wakeups_per_s: Math.round((b.switches - a.switches) / sec), priority};
  } finally {
    ws.close(); proc.kill(); await new Promise(r => proc.once('exit', r));
    // Chromium이 /tmp에 만드는 싱글턴 폴더(org.chromium.Chromium.*)는 종료해도 남으므로 함께 지웁니다.
    try { const d = dirname(readlinkSync(join(prof, 'SingletonSocket'))); if (d.startsWith('/tmp/org.chromium.Chromium.')) rmSync(d, {recursive: true, force: true}); } catch {}
    try { rmSync(prof, {recursive: true, force: true, maxRetries: 10, retryDelay: 500}); } catch {}
  }
}

const runs = [];
for (let i = 0; i < REPS; i++) { const r = await once(); runs.push(r); console.log(`${config} #${i + 1} ${JSON.stringify(r)}`); await sleep(3000); }
const med = k => { const v = runs.map(r => r[k]).filter(x => typeof x === 'number').sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };
if (!runs[0].series) console.log(`${config} 중앙값 ${JSON.stringify({raf: med('raf'), gpu_main_pct: med('gpu_main_pct'), chrome_cpu_pct: med('chrome_cpu_pct'), wakeups_per_s: med('wakeups_per_s'), focused: runs.map(r => r.focused).join('/')})}`);
server.close();
