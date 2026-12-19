'use strict';
// Claude Code CLI(`claude -p`)를 구독 로그인으로 호출하는 래퍼.
// API 키 방식은 사용량 과금이므로, API 관련 환경변수를 제거하고 로그인 방식을 확인한다.
const { spawn } = require('child_process');
const os = require('os');

const STRIP_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];

function cleanEnv() {
  const env = { ...process.env };
  for (const k of STRIP_ENV) delete env[k];
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  return env;
}

function hadApiEnv() {
  return STRIP_ENV.filter((k) => process.env[k]);
}

let authCache = null;
function checkAuth(force = false) {
  if (!force && authCache && Date.now() - authCache.at < 60000) return Promise.resolve(authCache.value);
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('claude', ['auth', 'status'], { env: cleanEnv(), cwd: os.tmpdir() });
    } catch (e) {
      return resolve({ cli: false, error: String(e.message || e) });
    }
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve({ cli: false, error: 'claude 명령을 찾을 수 없습니다.' }));
    child.on('close', () => {
      let info = {};
      try { info = JSON.parse(out); } catch (_) {}
      const value = {
        cli: true,
        loggedIn: !!info.loggedIn,
        authMethod: info.authMethod || null,
        subscriptionType: info.subscriptionType || null,
        safe: !!info.loggedIn && info.authMethod === 'claude.ai',
      };
      authCache = { at: Date.now(), value };
      resolve(value);
    });
  });
}

// prompt는 stdin으로 전달한다(긴 PRD 대응). 반환: { text, usage }
function runClaude({ system, prompt, model, signal, timeoutMs = 900000 }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p', '--output-format', 'json', '--tools', '',
      '--no-session-persistence', '--disable-slash-commands',
      '--system-prompt', system,
    ];
    if (model) args.push('--model', model);
    const child = spawn('claude', args, { cwd: os.tmpdir(), env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); fn(v); };
    const onAbort = () => { child.kill('SIGTERM'); finish(reject, new Error('중단됨')); };
    const timer = setTimeout(() => { child.kill('SIGTERM'); finish(reject, new Error(`호출 시간 초과(${Math.round(timeoutMs / 60000)}분)`)); }, timeoutMs);
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort); }
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (settled) return;
      let obj = null;
      try { obj = JSON.parse(out); } catch (_) {}
      if (Array.isArray(obj)) obj = obj.find((o) => o && o.type === 'result') || null;
      if (!obj) return finish(reject, new Error((err || out || `claude 종료 코드 ${code}`).trim().slice(0, 400)));
      if (obj.is_error) return finish(reject, new Error(String(obj.result || err || '호출 오류').slice(0, 400)));
      finish(resolve, { text: String(obj.result || ''), usage: obj.usage || {} });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

module.exports = { runClaude, checkAuth, hadApiEnv };
