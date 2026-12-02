// 실제 사이트와 여러 창을 FrameBudget 조건별로 띄워 전력·CPU·GPU 클럭·프레임 수를 잽니다.
// 사용법: node bench/realworld.mjs <chrome> sites|tabs [--reps 3] [--warmup 20] [--duration 30]
//   sites: 실제 사이트 3곳을 최대화 창으로 하나씩. 조건 none, fps15
//   tabs:  시험 장면 4개를 창 4개로 나란히. 조건 none, all15(전부 15), mixed(127.0.0.1만 15, localhost 창은 제한 없음)
// 필요: Linux RAPL(energy_uj 읽기 권한), nvidia-smi, Node 22 이상
import {spawn, execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFileSync, readdirSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const argv = process.argv.slice(2);
const [exe, scenario] = argv;
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i > 0 ? Number(argv[i + 1]) : d; };
const REPS = opt('reps', 3), WARMUP = opt('warmup', 20), DURATION = opt('duration', 30);
if (!exe || !['sites', 'tabs'].includes(scenario)) {
  console.error('사용법: node bench/realworld.mjs <chrome> sites|tabs [--reps 3] [--warmup 20] [--duration 30]');
  process.exit(2);
}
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
  if (!req.url.startsWith('/index.html')) { res.writeHead(404).end(); return; }
  res.writeHead(200, {'content-type': 'text/html'}).end(readFileSync(join(here, 'index.html')));
}).listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const port = server.address().port;
const scene = (host, s) => `http://${host}:${port}/index.html?scene=${s}&hud=0`;

// 장면 목록: 이름 → 여는 주소들(창 하나에 하나씩)
const SCENES = scenario === 'sites' ? {
  'earth.nullschool.net (바람 지도, Canvas)': ['https://earth.nullschool.net/'],
  'threejs.org 예제 (WebGL 애니메이션)': ['https://threejs.org/examples/webgl_animation_keyframes.html'],
  'www.naver.com (포털 첫 화면)': ['https://www.naver.com/'],
} : {
  '창 4개 (css, canvas, webgl, localhost webgl)': [scene('127.0.0.1', 'css'), scene('127.0.0.1', 'canvas'),
                                                  scene('127.0.0.1', 'webgl'), scene('localhost', 'webgl')],
};
const CONDITIONS = scenario === 'sites'
  ? {none: [], fps15: ['--framebudget-default-fps=15']}
  : {none: [], all15: ['--framebudget-default-fps=15'], mixed: ['--framebudget-sites=127.0.0.1=15']};

const RAPL = '/sys/class/powercap/intel-rapl:0';
const raplMax = Number(readFileSync(`${RAPL}/max_energy_range_uj`, 'utf8'));
const energy = () => Number(readFileSync(`${RAPL}/energy_uj`, 'utf8'));

// 브라우저 프로세스와 그 하위 프로세스 전체의 CPU 시간(틱)
function treeTicks(root) {
  const procs = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const s = readFileSync(`/proc/${d}/stat`, 'utf8');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
      procs.push({pid: Number(d), ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12])});
    } catch {}
  }
  const inTree = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (!inTree.has(p.pid) && inTree.has(p.ppid)) { inTree.add(p.pid); grew = true; }
  }
  return procs.filter(p => inTree.has(p.pid)).reduce((a, p) => a + p.ticks, 0);
}

async function launch(flags, maximized) {
  const profile = mkdtempSync(join(tmpdir(), 'fb-real-'));
  const proc = spawn(exe, ['--no-sandbox', '--test-type', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', ...(maximized ? ['--start-maximized'] : []),
    ...flags, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
  launched.add(proc); proc.once('exit', () => launched.delete(proc));
  const ws = new WebSocket(await new Promise((resolve, reject) => {
    let buf = '';
    proc.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); });
    proc.on('exit', c => reject(new Error(`chrome 종료(${c})`)));
  }));
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map(), handlers = [];
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) pend.get(m.id)?.(m); else handlers.forEach(h => h(m)); };
  const send = (method, params = {}, sessionId) => new Promise(r => {
    pend.set(++id, r); ws.send(JSON.stringify({id, method, params, ...(sessionId && {sessionId})}));
  });
  const exited = new Promise(r => proc.once('exit', r));
  return {proc, send, on: h => handlers.push(h), close: async () => {
    ws.close(); proc.kill(); await exited;
    // Chromium이 /tmp에 만드는 싱글턴 폴더(org.chromium.Chromium.*)는 종료해도 남으므로 함께 지웁니다.
    try { const d = dirname(readlinkSync(join(profile, 'SingletonSocket'))); if (d.startsWith('/tmp/org.chromium.Chromium.')) rmSync(d, {recursive: true, force: true}); } catch {}
    try { rmSync(profile, {recursive: true, force: true, maxRetries: 10, retryDelay: 500}); } catch {}
  }};
}

// 창마다 FrameBudget이 세는 그린 프레임 수로 FPS를 냅니다. 측정 구간이 끝난 뒤
// chrome://framebudget 창을 열어 탭별 누적값을 두 번 읽고, 통계가 찍힌 시각으로 나눕니다.
async function tabFps(b, titles) {
  const {targetId} = (await b.send('Target.createTarget', {url: 'chrome://framebudget', newWindow: true})).result;
  const {sessionId} = (await b.send('Target.attachToTarget', {targetId, flatten: true})).result;
  // 측정 대상 창을 다 가리면 그 창이 그리기를 멈추므로 작게 띄웁니다.
  const {windowId} = (await b.send('Browser.getWindowForTarget', {targetId})).result;
  await b.send('Browser.setWindowBounds', {windowId, bounds: {left: 0, top: 0, width: 400, height: 300}});
  const read = async () => (await b.send('Runtime.evaluate', {awaitPromise: true, returnByValue: true, expression: `
    new Promise(r => { const o = framebudget.onState; framebudget.onState = s => { framebudget.onState = o; o(s);
      r(s.tabs.map(t => ({title: t.stats.title ?? t.title, drawn: t.stats.drawn, time: t.stats.time}))); };
      chrome.send('getState'); })`}, sessionId)).result.result.value;
  await sleep(3000);
  const a = await read();
  await sleep(6000);
  const c = await read();
  return titles.map(title => {
    const x = a.find(t => t.title === title), y = c.find(t => t.title === title);
    return x && y && y.time > x.time ? +((y.drawn - x.drawn) / ((y.time - x.time) / 1000)).toFixed(1) : null;
  });
}

async function runOnce(urls, flags) {
  const b = await launch(flags, urls.length === 1);
  try {
    const first = (await b.send('Target.getTargets')).result.targetInfos.find(t => t.type === 'page');
    const sessions = [];
    for (const [i, url] of urls.entries()) {
      const targetId = i === 0 ? first.targetId
        : (await b.send('Target.createTarget', {url: 'about:blank', newWindow: true})).result.targetId;
      const {sessionId} = (await b.send('Target.attachToTarget', {targetId, flatten: true})).result;
      if (urls.length > 1) {
        const {windowId} = (await b.send('Browser.getWindowForTarget', {targetId})).result;
        await b.send('Browser.setWindowBounds', {windowId, bounds: {left: (i % 2) * 960, top: Math.floor(i / 2) * 540, width: 960, height: 520}});
      }
      await b.send('Page.navigate', {url}, sessionId);
      sessions.push(sessionId);
    }
    await sleep(5000);
    // 탭 통계를 창별로 찾을 수 있게 제목을 붙입니다.
    for (const [i, sessionId] of sessions.entries()) {
      await b.send('Runtime.evaluate', {expression: `document.title = 'fb-window-${i}'`}, sessionId);
    }
    await sleep(Math.max(0, WARMUP - 5) * 1000);
    const smi = spawn('nvidia-smi', ['--query-gpu=power.draw,clocks.gr,pstate', '--format=csv,noheader,nounits', '-lms', '500']);
    let smiOut = '';
    smi.stdout.on('data', d => smiOut += d);
    const e0 = energy(), t0 = treeTicks(b.proc.pid), w0 = Date.now();
    await sleep(DURATION * 1000);
    const e1 = energy(), t1 = treeTicks(b.proc.pid), sec = (Date.now() - w0) / 1000;
    smi.kill();
    const rows = smiOut.trim().split('\n').map(l => l.split(',').map(s => s.trim()));
    const med = a => [...a].sort((x, y) => x - y)[a.length >> 1];
    const pstates = rows.map(r => r[2]);
    const fps = await tabFps(b, sessions.map((_, i) => `fb-window-${i}`));
    return {
      pkg_w: +(((e1 - e0 + raplMax) % raplMax) / 1e6 / sec).toFixed(2),
      dgpu_w: +(rows.reduce((a, r) => a + Number(r[0]), 0) / rows.length).toFixed(2),
      gpu_mhz: med(rows.map(r => Number(r[1]))),
      pstate: pstates.sort((a, b) => pstates.filter(v => v === b).length - pstates.filter(v => v === a).length)[0],
      chrome_cpu_pct: +((t1 - t0) / sec).toFixed(1),  // 틱 100개 = 코어 1개 1초
      fps,
    };
  } finally {
    await b.close();
  }
}

const results = [];
const conds = Object.keys(CONDITIONS);
let n = 0;
const total = Object.keys(SCENES).length * conds.length * REPS;
for (let rep = 0; rep < REPS; rep++) {
  for (const [name, urls] of Object.entries(SCENES)) {
    const order = conds.map((_, i) => conds[(i + rep) % conds.length]);  // 반복마다 순서를 돌립니다
    for (const cond of order) {
      const r = {rep, scene: name, condition: cond, ...(await runOnce(urls, CONDITIONS[cond]))};
      results.push(r);
      console.log(`[${++n}/${total}] ${name} ${cond}: pkg ${r.pkg_w}W dgpu ${r.dgpu_w}W total ${(r.pkg_w + r.dgpu_w).toFixed(1)}W ` +
                  `chrome ${r.chrome_cpu_pct}% gpu ${r.gpu_mhz}MHz ${r.pstate} fps ${r.fps.join('/')}`);
      await sleep(5000);
    }
  }
}
server.close();

// 조건별 중앙값
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const summary = [];
for (const name of Object.keys(SCENES)) {
  let base;
  for (const cond of conds) {
    const rs = results.filter(r => r.scene === name && r.condition === cond);
    const row = {scene: name, condition: cond, n: rs.length,
      pkg_w: median(rs.map(r => r.pkg_w)), dgpu_w: median(rs.map(r => r.dgpu_w)),
      total_w: median(rs.map(r => r.pkg_w + r.dgpu_w)), chrome_cpu_pct: median(rs.map(r => r.chrome_cpu_pct)),
      gpu_mhz: median(rs.map(r => r.gpu_mhz)), pstate: rs.map(r => r.pstate).join('/'),
      fps: rs[0].fps.map((_, i) => median(rs.map(r => r.fps[i])))};
    base ??= row;
    row.total_vs_none_pct = +((row.total_w / base.total_w - 1) * 100).toFixed(1);
    row.cpu_vs_none_pct = +((row.chrome_cpu_pct / base.chrome_cpu_pct - 1) * 100).toFixed(1);
    summary.push(row);
  }
}
console.log('\n=== 요약 (중앙값) ===');
console.table(summary.map(r => ({...r, total_w: +r.total_w.toFixed(2), fps: r.fps.join('/')})));

const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const out = join(here, 'results', `${stamp}-chrome-${scenario}`);
mkdirSync(out, {recursive: true});
writeFileSync(join(out, 'runs.json'), JSON.stringify(results, null, 1));
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 1));
writeFileSync(join(out, 'meta.json'), JSON.stringify({
  exe, scenario, reps: REPS, warmup: WARMUP, duration: DURATION, scenes: SCENES, conditions: CONDITIONS,
  version: execFileSync(exe, ['--version']).toString().trim(), date: new Date().toISOString(),
}, null, 1));
console.log(`결과: ${out}`);
