'use strict';
// 로컬 전용 서버(127.0.0.1). 외부에 배포하지 않는다. 의존성 없음.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkAuth, hadApiEnv } = require('./lib/claude');
const { runPipeline, agentStatus } = require('./lib/pipeline');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3939;
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(__dirname, 'public');
const RUNS = path.join(__dirname, 'runs');
const MAX_PRD = 80000;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

const jobs = new Map();
let activeJobId = null;

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let b = '';
  req.on('data', (d) => { b += d; if (b.length > MAX_PRD + 20000) { reject(new Error('요청이 너무 큽니다')); req.destroy(); } });
  req.on('end', () => resolve(b));
  req.on('error', reject);
});

function emitTo(job, ev) {
  if (ev.type === 'snapshot') job.events = job.events.filter((e) => !(e.type === 'snapshot' && e.code === ev.code));
  job.events.push(ev);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of job.clients) res.write(line);
}

async function startJob(config) {
  const id = crypto.randomBytes(6).toString('hex');
  const ctrl = new AbortController();
  const job = { id, events: [], clients: new Set(), done: false, ctrl, startedAt: Date.now() };
  jobs.set(id, job);
  activeJobId = id;
  const emit = (ev) => emitTo(job, ev);
  emit({ type: 'start', id, at: job.startedAt });
  (async () => {
    try {
      const result = await runPipeline({ config, emit, signal: ctrl.signal });
      const file = `${new Date(job.startedAt).toISOString().replace(/[:.]/g, '-')}.json`;
      fs.mkdirSync(RUNS, { recursive: true });
      fs.writeFileSync(path.join(RUNS, file), JSON.stringify({ savedAt: Date.now(), prdPreview: String(config.prd).slice(0, 200), result }, null, 1));
      emit({ type: 'done', result, file });
    } catch (e) {
      emit({ type: ctrl.signal.aborted ? 'cancelled' : 'error', msg: e.message });
    } finally {
      job.done = true;
      if (activeJobId === id) activeJobId = null;
      for (const res of job.clients) res.end();
      job.clients.clear();
    }
  })();
  return id;
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;
  try {
    // 다른 사이트에서 이 로컬 서버로 요청을 보내는 것을 막는다.
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { res.writeHead(403); return res.end('forbidden'); }
    if (req.method === 'POST' && req.headers.origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)) { res.writeHead(403); return res.end('forbidden'); }

    if (p === '/api/status' && req.method === 'GET') {
      const auth = await checkAuth(url.searchParams.get('force') === '1');
      return json(res, 200, { auth, ignoredEnv: hadApiEnv(), nested: !!process.env.CLAUDECODE, activeJobId, agents: agentStatus() });
    }
    if (p === '/api/runs' && req.method === 'GET') {
      let files = [];
      try { files = fs.readdirSync(RUNS).filter((f) => f.endsWith('.json')).sort().reverse().slice(0, 30); } catch (_) {}
      const list = files.map((f) => {
        try {
          const o = JSON.parse(fs.readFileSync(path.join(RUNS, f), 'utf8'));
          const t = o.result.summary.totals;
          return { file: f, savedAt: o.savedAt, prdPreview: o.prdPreview, tcs: t.tcs, unresolved: t.unresolved };
        } catch (_) { return { file: f }; }
      });
      return json(res, 200, { runs: list });
    }
    let m;
    if ((m = p.match(/^\/api\/runs\/([\w.-]+\.json)$/)) && req.method === 'GET') {
      const f = path.join(RUNS, m[1]);
      if (!fs.existsSync(f)) return json(res, 404, { error: '없는 실행 기록' });
      return json(res, 200, JSON.parse(fs.readFileSync(f, 'utf8')));
    }
    if (p === '/api/jobs' && req.method === 'POST') {
      if (activeJobId) return json(res, 409, { error: '이미 실행 중인 작업이 있습니다', activeJobId });
      const auth = await checkAuth(true);
      if (!auth.cli) return json(res, 400, { error: 'claude 명령을 찾을 수 없습니다. Claude Code 설치 후 다시 시도하세요.' });
      if (!auth.safe) return json(res, 400, { error: `구독 로그인(claude.ai)이 아니라서 실행을 막았습니다(현재: ${auth.authMethod || '로그아웃'}). API 방식은 사용량 과금이 발생할 수 있습니다. 터미널에서 "claude auth login"으로 구독 계정에 로그인하세요.` });
      if (process.env.CLAUDECODE) return json(res, 400, { error: '이 서버가 Claude Code 세션 안에서 실행되고 있어 호출할 수 없습니다. 일반 터미널에서 서버를 다시 시작하세요.' });
      let cfg;
      try { cfg = JSON.parse(await readBody(req)); } catch (_) { return json(res, 400, { error: '잘못된 요청' }); }
      const prd = String(cfg.prd || '').trim();
      if (prd.length < 30) return json(res, 400, { error: 'PRD 내용이 너무 짧습니다' });
      if (prd.length > MAX_PRD) return json(res, 400, { error: `PRD가 너무 깁니다(최대 ${MAX_PRD.toLocaleString()}자)` });
      for (const k of ['model', 'writerModel', 'graderModel', 'checkerModel']) if (cfg[k] && !/^(sonnet|opus|haiku)$/.test(cfg[k])) return json(res, 400, { error: `지원하지 않는 모델: ${k}` });
      const id = await startJob({ ...cfg, prd });
      return json(res, 200, { id });
    }
    if ((m = p.match(/^\/api\/jobs\/(\w+)\/stream$/)) && req.method === 'GET') {
      const job = jobs.get(m[1]);
      if (!job) return json(res, 404, { error: '없는 작업(서버가 재시작됐을 수 있습니다)' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      for (const ev of job.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      if (job.done) return res.end();
      job.clients.add(res);
      req.on('close', () => job.clients.delete(res));
      return;
    }
    if ((m = p.match(/^\/api\/jobs\/(\w+)\/cancel$/)) && req.method === 'POST') {
      const job = jobs.get(m[1]);
      if (!job) return json(res, 404, { error: '없는 작업' });
      job.ctrl.abort();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, p);
    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
    else res.end();
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`TC 루프 웹 인터페이스: http://${HOST}:${PORT}  (이 PC에서만 접속 가능)`);
  const env = hadApiEnv();
  if (env.length) console.log(`참고: ${env.join(', ')} 환경변수는 과금 방지를 위해 호출 시 제거됩니다.`);
  const auth = await checkAuth(true);
  if (!auth.cli) console.log('경고: claude 명령을 찾을 수 없습니다.');
  else if (!auth.safe) console.log(`경고: 구독 로그인(claude.ai)이 아닙니다(현재: ${auth.authMethod || '로그아웃'}). 실행이 차단됩니다.`);
  else console.log(`로그인 확인: claude.ai 구독(${auth.subscriptionType || '?'}) — API 과금 없음`);
  if (process.env.CLAUDECODE) console.log('경고: Claude Code 세션 안에서 실행 중입니다. 일반 터미널에서 실행해야 호출이 가능합니다.');
});
