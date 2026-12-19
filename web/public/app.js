'use strict';
const AXES = [['coverage', '커버리지'], ['clarity', '명확성'], ['feasibility', '실행가능성'], ['priority', '우선순위'], ['dedup', '중복/누락']];
const TYPES = ['정상', '비정상', '경계값'];
const STATE_LABEL = { queued: '대기', spec: '명세 점검 중 · tc-spec-checker', generating: '생성 중 · tc-writer', grading: '채점 중 · tc-grader', rewriting: '재작성 중 · tc-writer', done: '완료', error: '오류' };
const STATUS_LABEL = { pass: '통과', fail: '미달', pending: '채점 대기', unresolved: '미통과' };

// 모델이 이미 붙인 번호("1)", "1.", "(1)", "①" 등)를 지우고 1. 2. 3. 으로만 표시한다.
const stripNum = (s) => String(s ?? '').replace(/^\s*(?:\(?\d{1,2}\s*[.)\]:：](?!\d)|[\u2460-\u2473])\s*/, '').trim();
const stepText = (steps) => (steps || []).map((x, i) => `${i + 1}. ${stripNum(x)}`).join('\n');

const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) { if (kid == null || kid === false) continue; el.append(kid.nodeType ? kid : document.createTextNode(String(kid))); }
  return el;
}

const S = {
  auth: null, nested: false, jobId: null, es: null, running: false, stage: null,
  domains: [], policyGaps: [], logs: [], result: null, cfg: { passTotal: 80, axisFloor: 12, maxRounds: 5 },
  filters: { grade: 'all', gradeDomain: '', finalDomain: '', finalPri: '', finalType: '', finalStatus: '' },
  usage: null, tab: 'progress',
};

// ---------- 상태 ----------
async function api(path, opts) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `요청 실패(${r.status})`);
  return j;
}
function dom(code) { return S.domains.find((d) => d.code === code); }

function resetRun() {
  S.domains = []; S.policyGaps = []; S.logs = []; S.result = null; S.stage = null; S.usage = null;
}

function applyEvent(ev) {
  switch (ev.type) {
    case 'start': S.running = true; break;
    case 'stage': S.stage = ev.stage; if (ev.msg) S.logs.push({ level: 'info', msg: ev.msg, at: Date.now() }); break;
    case 'log': S.logs.push(ev); break;
    case 'domains':
      S.policyGaps = ev.policyGaps || [];
      S.domains = ev.domains.map((d) => ({ ...d, state: 'queued', round: 0, tcs: [], matrix: { cells: [], gaps: [], unassigned: 0 }, error: null }));
      break;
    case 'snapshot': {
      const d = dom(ev.code);
      if (d) { d.state = ev.state; d.round = ev.round; d.tcs = ev.tcs; d.matrix = ev.matrix; d.spec = ev.spec || null; if (ev.elements) d.elements = ev.elements; }
      break;
    }
    case 'done':
      S.running = false; S.result = ev.result; S.stage = 'done'; S.usage = ev.result.summary.usage;
      S.cfg = { ...S.cfg, ...ev.result.config };
      // 최종 결과는 재작성 회차를 rounds로 담는다(실행 중 스냅샷은 round). 화면은 round로 통일한다.
      S.domains = ev.result.domains.map((d) => ({ ...d, round: d.rounds ?? d.round ?? 0 }));
      S.logs.push({ level: 'ok', msg: `완료 — 결과 저장: web/runs/${ev.file}`, at: Date.now() });
      loadRuns();
      break;
    case 'error': S.running = false; S.logs.push({ level: 'error', msg: `오류: ${ev.msg}`, at: Date.now() }); break;
    case 'cancelled': S.running = false; S.logs.push({ level: 'warn', msg: '사용자가 중단했습니다', at: Date.now() }); break;
  }
}

let raf = 0;
function render() { cancelAnimationFrame(raf); raf = requestAnimationFrame(renderAll); }

// ---------- 서버 연결 ----------
function attach(jobId) {
  if (S.es) S.es.close();
  S.jobId = jobId;
  resetRun();
  S.running = true;
  const es = new EventSource(`/api/jobs/${jobId}/stream`);
  S.es = es;
  es.onmessage = (m) => { applyEvent(JSON.parse(m.data)); render(); };
  es.onerror = () => { es.close(); if (S.es === es) S.es = null; if (S.running && !S.result) { S.running = false; S.logs.push({ level: 'warn', msg: '서버 연결이 끊겼습니다', at: Date.now() }); } render(); };
  switchTab('progress');
  render();
}

async function runLoop() {
  const prd = $('#prd').value.trim();
  const cfg = {
    prd, writerModel: $('#writerModel').value, graderModel: $('#graderModel').value, checkerModel: $('#checkerModel').value, passTotal: +$('#passTotal').value, axisFloor: +$('#axisFloor').value,
    maxRounds: +$('#maxRounds').value, concurrency: +$('#concurrency').value, scope: $('#scope').value.trim(),
  };
  S.cfg = { passTotal: cfg.passTotal, axisFloor: cfg.axisFloor, maxRounds: cfg.maxRounds };
  try {
    $('#runBtn').disabled = true;
    const { id } = await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
    attach(id);
  } catch (e) { showBanner(e.message); render(); }
}

async function cancelLoop() {
  if (!S.jobId) return;
  await api(`/api/jobs/${S.jobId}/cancel`, { method: 'POST' }).catch(() => {});
}

function showBanner(msg, warn) {
  const b = $('#banner');
  b.textContent = msg; b.className = `banner${warn ? ' warn' : ''}`;
}

function handleActiveJob(activeId) {
  const bar = $('#jobBar');
  if (!activeId || S.es || S.jobId === activeId) { bar.classList.add('hidden'); return; }
  if (!S.result && !S.running) { attach(activeId); bar.classList.add('hidden'); return; }
  bar.replaceChildren('실행 중인 작업이 있습니다. 지금 화면은 저장된 기록입니다. ',
    h('button', { class: 'btn primary', onclick: () => { bar.classList.add('hidden'); attach(activeId); } }, '진행 중인 작업 보기'));
  bar.classList.remove('hidden');
}

// 다른 곳(터미널 등)에서 시작된 작업도 알아챌 수 있게 주기적으로 확인한다.
setInterval(async () => {
  if (S.es) return;
  try { const st = await api('/api/status'); handleActiveJob(st.activeJobId); } catch (_) {}
}, 5000);

async function loadStatus() {
  try {
    const st = await api('/api/status');
    S.auth = st.auth; S.nested = st.nested; S.ignoredEnv = st.ignoredEnv; S.agents = st.agents;
    if (!st.auth.cli) showBanner('claude 명령을 찾을 수 없습니다. Claude Code를 설치한 뒤 새로고침하세요.');
    else if (!st.auth.safe) showBanner(`구독 로그인(claude.ai)이 아닙니다(현재: ${st.auth.authMethod || '로그아웃'}). API 방식은 사용량 과금이 생길 수 있어 실행을 막았습니다. 터미널에서 "claude auth login"으로 구독 계정에 로그인하세요.`);
    else if (st.nested) showBanner('이 서버가 Claude Code 세션 안에서 실행되고 있어 호출할 수 없습니다. 일반 터미널에서 서버를 다시 시작하세요.', true);
    else $('#banner').className = 'banner hidden';
    handleActiveJob(st.activeJobId);
  } catch (e) { showBanner('서버에 연결할 수 없습니다.'); }
  render();
}

async function loadRuns() {
  try {
    const { runs } = await api('/api/runs');
    const sel = $('#runsSel');
    sel.length = 1;
    for (const r of runs) {
      const label = r.savedAt ? `${new Date(r.savedAt).toLocaleString('ko-KR')} · TC ${r.tcs}건${r.unresolved ? ` · 미통과 ${r.unresolved}` : ''}` : r.file;
      sel.append(h('option', { value: r.file }, label));
    }
  } catch (_) {}
}

async function loadSaved(file) {
  const o = await api(`/api/runs/${file}`);
  if (S.es) { S.es.close(); S.es = null; }
  S.jobId = null; // 저장 기록을 보는 동안에는 진행 중인 작업과 연결되지 않은 상태로 둔다
  resetRun();
  S.running = false;
  applyEvent({ type: 'done', result: o.result, file });
  S.logs = [{ level: 'ok', msg: `저장된 실행을 불러왔습니다 (${new Date(o.savedAt).toLocaleString('ko-KR')})`, at: Date.now() }];
  switchTab('summary');
  render();
}

// ---------- 렌더링 ----------
function switchTab(t) {
  S.tab = t;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === t);
  for (const s of document.querySelectorAll('.tab')) s.classList.toggle('hidden', s.id !== `tab-${t}`);
  render();
}

function renderAll() {
  renderChips();
  const prd = $('#prd').value.trim();
  const blocked = !S.auth || !S.auth.cli || !S.auth.safe || S.nested;
  $('#runBtn').disabled = S.running || blocked || prd.length < 30;
  $('#cancelBtn').classList.toggle('hidden', !S.running);
  $('#runBtn').classList.toggle('hidden', S.running);
  $('#runHint').textContent = S.running ? '실행 중… 새로고침해도 이어서 볼 수 있습니다.' : '구독 사용량이 소모됩니다. 영역 1개(TC 약 30건)에 호출 약 8회·출력 약 10만 토큰이 들었으니, 긴 PRD는 "대상 범위"로 일부 영역부터 돌리세요.';
  ({ progress: renderProgress, matrix: renderMatrix, grades: renderGrades, final: renderFinal, summary: renderSummary })[S.tab]();
}

function renderChips() {
  const el = $('#statusChips');
  el.replaceChildren();
  const a = S.auth;
  if (!a) return el.append(h('span', { class: 'chip' }, '상태 확인 중…'));
  if (!a.cli) el.append(h('span', { class: 'chip bad' }, 'claude CLI 없음'));
  else if (a.safe) el.append(h('span', { class: 'chip ok' }, `구독 로그인 · ${a.subscriptionType || '?'} · API 과금 없음`));
  else el.append(h('span', { class: 'chip bad' }, `API 방식 로그인 — 차단됨`));
  if (S.ignoredEnv && S.ignoredEnv.length) el.append(h('span', { class: 'chip warn', title: S.ignoredEnv.join(', ') }, 'API 환경변수 무시됨'));
  if (S.agents) for (const [k, n] of [['writer', 'tc-writer'], ['grader', 'tc-grader'], ['checker', 'tc-spec-checker']]) el.append(h('span', { class: `chip ${S.agents[k] ? 'info' : 'warn'}`, title: S.agents[k] ? `.claude/agents/${n}.md` : '에이전트 파일이 없어 SKILL.md 지침을 대신 사용' }, `${n} ${S.agents[k] ? '연결됨' : '파일 없음'}`));
  el.append(h('span', { class: 'chip' }, '로컬 전용 127.0.0.1'));
  if (S.usage) el.append(h('span', { class: 'chip info' }, `호출 ${S.usage.calls}회 · 토큰 입력 ${fmt(S.usage.input + S.usage.cacheRead)} / 출력 ${fmt(S.usage.output)}`));
}
const fmt = (n) => Number(n || 0).toLocaleString('ko-KR');
const time = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour12: false });

function counts(d) {
  const c = { pass: 0, fail: 0, pending: 0, unresolved: 0 };
  for (const t of d.tcs) c[t.status]++;
  return c;
}

function renderProgress() {
  const root = $('#tab-progress');
  root.replaceChildren();
  if (!S.domains.length && !S.running && !S.logs.length) return root.append(h('div', { class: 'empty' }, 'PRD를 입력하고 "루프 실행"을 누르세요.'));
  const order = ['extract', 'spec', 'generate', 'grade', 'rewrite', 'done'];
  // 에이전트 분리 전에 저장된 실행(agents 정보 없음)에는 에이전트 이름을 붙이지 않는다.
  const tag = S.result && !S.result.agents ? { w: '', g: '', c: '' } : { w: ' · tc-writer', g: ' · tc-grader', c: ' · tc-spec-checker' };
  const names = { extract: `① 요소 추출${tag.w}`, spec: `명세 점검${tag.c}`, generate: `② TC 생성${tag.w}`, grade: `③ 채점${tag.g}`, rewrite: `④ 재작성${tag.w}`, done: '⑤ 최종본' };
  const allDone = S.domains.length && S.domains.every((d) => d.state === 'done' || d.state === 'error');
  const states = S.domains.map((d) => d.state);
  const reached = { extract: !!S.domains.length || S.stage === 'extract', spec: S.domains.some((d) => d.spec), generate: states.some((s) => s !== 'queued'), grade: S.domains.some((d) => d.tcs.some((t) => t.grade)), rewrite: S.domains.some((d) => d.round > 0), done: !!S.result };
  const shown = order.filter((k) => k !== 'spec' || !S.result || S.domains.some((d) => d.spec));
  root.append(h('div', { class: 'stepper' }, shown.map((k) => h('span', { class: `step${reached[k] ? ' done' : ''}${!S.result && S.stage === k ? ' on' : ''}` }, names[k]))));
  if (S.policyGaps.length) root.append(h('div', { class: 'card' }, h('h3', null, `PRD에서 정해지지 않은 항목 (기획 확인 필요 후보 ${S.policyGaps.length}건)`), h('ul', null, S.policyGaps.map((g) => h('li', null, g)))));
  root.append(h('div', { class: 'grid' }, S.domains.map((d) => {
    const c = counts(d); const n = d.tcs.length || 1;
    return h('div', { class: 'dcard' },
      h('div', { class: 't' }, h('span', { class: 'n' }, `${d.code} · ${d.name}`), h('span', { class: `badge ${d.state === 'done' ? 'ok' : d.state === 'error' ? 'bad' : d.state === 'queued' ? 'gray' : 'info'}` }, STATE_LABEL[d.state] || d.state)),
      h('div', { class: 'm' }, `요소 ${d.elements.length}개 · TC ${d.tcs.length}건 · 재작성 ${d.round}회차 · 매트릭스 빈 칸 ${d.matrix.gaps.length}`),
      h('div', { class: 'bar' }, [['p', c.pass], ['f', c.fail], ['u', c.unresolved], ['w', c.pending]].map(([k, v]) => h('i', { class: k, style: `width:${(v / n) * 100}%` }))),
      h('div', { class: 'm' }, `통과 ${c.pass} · 미달 ${c.fail} · 미통과 ${c.unresolved} · 대기 ${c.pending}`),
      d.error ? h('div', { class: 'm', style: 'color:var(--bad)' }, d.error) : null);
  })));
  const log = h('div', { class: 'log' }, S.logs.slice(-200).map((l) => h('div', { class: l.level }, h('time', null, time(l.at)), l.msg)));
  root.append(log);
  log.scrollTop = log.scrollHeight;
}

function renderMatrix() {
  const root = $('#tab-matrix');
  root.replaceChildren();
  if (!S.domains.some((d) => d.matrix.cells.length || d.spec)) return root.append(h('div', { class: 'empty' }, '실행하면 영역별 요소×유형 매트릭스가 여기에 표시됩니다.'));
  root.append(h('p', { class: 'reason' }, '커버리지 채점의 근거입니다. 초록=필수 칸이 채워짐 · 빨강=필수인데 TC 0개(빈 칸) · 회색=해당 없음 · 파랑=필수 아님이지만 TC 있음. 이 표는 모델이 아니라 코드가 TC 목록에서 계산합니다.'));
  for (const d of S.domains) {
    if (!d.matrix.cells.length) continue;
    root.append(h('h3', null, `${d.code} · ${d.name}`, d.matrix.gaps.length ? h('span', { class: 'badge bad', style: 'margin-left:8px' }, `빈 칸 ${d.matrix.gaps.length}`) : h('span', { class: 'badge ok', style: 'margin-left:8px' }, '빈 칸 없음')));
    root.append(h('div', { class: 'tw' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, '화면 요소'), h('th', null, '종류'), TYPES.map((t) => h('th', { class: 'num' }, t)))),
      h('tbody', null, d.matrix.cells.map((r) => h('tr', null, h('td', null, r.element), h('td', null, r.kind || '-'),
        TYPES.map((ty) => {
          const n = r.counts[ty]; const req = r.required.includes(ty);
          const cls = req ? (n ? 'ok' : 'gap') : (n ? 'extra' : 'na');
          return h('td', { class: `mcell ${cls}` }, req || n ? String(n) : '–');
        })))))));
    if (d.matrix.unassigned) root.append(h('p', { class: 'reason' }, `요소 목록과 매칭되지 않은 TC ${d.matrix.unassigned}건(요소명 불일치)`));
    if (d.spec && d.spec.clauses.length) {
      const cov = d.spec.coverage.length ? d.spec.coverage : d.spec.clauses.map((c) => ({ ...c, tcs: null, missing: null }));
      const gapN = d.spec.gaps.length;
      root.append(h('h3', { style: 'margin-top:14px' }, `${d.code} 명세 조항 대조 · tc-spec-checker`,
        d.spec.checks ? h('span', { class: `badge ${gapN ? 'bad' : 'ok'}`, style: 'margin-left:8px' }, gapN ? `누락 ${gapN}/${d.spec.clauses.length}` : `전 조항 대응 ${d.spec.clauses.length}/${d.spec.clauses.length}`) : h('span', { class: 'badge gray', style: 'margin-left:8px' }, '대조 전')));
      root.append(h('p', { class: 'reason' }, '작성 에이전트의 요소 목록과 별개로, PRD만 보고 뽑은 조항 목록입니다. 매트릭스가 "뽑은 요소 안의 빈 칸"을 잡는다면 이 표는 "요소 목록 자체의 누락"을 잡습니다. 빠진 유형은 대응 TC의 유형으로 코드가 계산합니다.'));
      root.append(h('div', { class: 'tw' }, h('table', null,
        h('thead', null, h('tr', null, ['ID', '조항', '출처', '필요 유형', '대응 TC', '빠진 유형'].map((c) => h('th', { class: 'nw' }, c)))),
        h('tbody', null, cov.map((c) => h('tr', null, h('td', { class: 'nw' }, c.id), h('td', null, c.text), h('td', { class: 'nw' }, c.source || '-'), h('td', { class: 'nw' }, c.types.join('/')),
          h('td', null, c.tcs == null ? '-' : c.tcs.length ? c.tcs.join(', ') : '없음'),
          h('td', { class: `nw mcell ${c.missing == null ? 'na' : c.missing.length ? 'gap' : 'ok'}` }, c.missing == null ? '-' : c.missing.length ? c.missing.join('/') : '없음')))))));
    }
  }
}

function scoreCell(v, floor) { return h('td', { class: `num ${v < floor ? 's-low' : v < 16 ? 's-mid' : ''}` }, v); }

function allTcs() { return S.domains.flatMap((d) => d.tcs.map((t) => ({ ...t, domain: d.code, domainName: d.name }))); }

function renderGrades() {
  const root = $('#tab-grades');
  root.replaceChildren();
  const tcs = allTcs();
  if (!tcs.length) return root.append(h('div', { class: 'empty' }, '채점 결과가 아직 없습니다.'));
  const f = S.filters;
  const sel = (key, opts) => h('select', { class: 'sel', onchange: (e) => { f[key] = e.target.value; render(); } }, opts.map(([v, l]) => h('option', { value: v, selected: f[key] === v }, l)));
  root.append(h('div', { class: 'filters' },
    sel('grade', [['all', '전체'], ['fail', '미달·미통과'], ['rewritten', '재작성 이력 있음'], ['pass', '통과']]),
    sel('gradeDomain', [['', '모든 영역'], ...S.domains.map((d) => [d.code, `${d.code} ${d.name}`])]),
    h('span', { class: 'reason' }, `통과 기준: 총점 ${S.cfg.passTotal} 이상 + 모든 축 ${S.cfg.axisFloor} 이상 (판정은 코드가 계산)`)));
  const rows = tcs.filter((t) => (!f.gradeDomain || t.domain === f.gradeDomain) &&
    (f.grade === 'all' || (f.grade === 'fail' && (t.status === 'fail' || t.status === 'unresolved')) || (f.grade === 'rewritten' && t.rewriteCount > 0) || (f.grade === 'pass' && t.status === 'pass')));
  root.append(h('div', { class: 'tw' }, h('table', null,
    h('thead', null, h('tr', null, h('th', null, 'TC ID'), h('th', null, '요소 · 유형'), h('th', null, '제목'), AXES.map(([, l]) => h('th', { class: 'num' }, l)), h('th', { class: 'num' }, '합계'), h('th', null, '판정'), h('th', { class: 'num' }, '재작성'))),
    h('tbody', null, rows.map((t) => h('tr', { class: 'clk', onclick: () => openDrawer(t.domain, t.id) },
      h('td', null, t.id), h('td', null, `${t.element} · ${t.type}`), h('td', null, t.title),
      AXES.map(([k]) => (t.grade ? scoreCell(t.grade[k], S.cfg.axisFloor) : h('td', { class: 'num' }, '-'))),
      h('td', { class: 'num' }, t.grade ? h('b', null, t.grade.total) : '-'),
      h('td', null, statusBadge(t)), h('td', { class: 'num' }, t.rewriteCount)))))));
  if (!rows.length) root.append(h('div', { class: 'empty' }, '조건에 맞는 TC가 없습니다.'));
}

function statusBadge(t) {
  const cls = { pass: 'ok', fail: 'warn', unresolved: 'bad', pending: 'gray' }[t.status];
  const label = t.status === 'unresolved' ? `${t.rewriteCount}회 재작성 후 미통과` : STATUS_LABEL[t.status];
  return h('span', { class: `badge ${cls}` }, label);
}

function openDrawer(code, id) {
  const d = dom(code); const t = d && d.tcs.find((x) => x.id === id);
  if (!t) return;
  const body = $('#drawerBody');
  const dlg = $('#drawer');
  const g = t.grade;
  body.replaceChildren(
    h('button', { class: 'btn x', onclick: () => dlg.close() }, '닫기'),
    h('h2', null, `${t.id} · ${t.title}`),
    h('div', { style: 'margin:6px 0' }, statusBadge(t), ' ', h('span', { class: 'badge info' }, t.priority), ' ', h('span', { class: 'badge gray' }, t.type), t.needsConfirm ? [' ', h('span', { class: 'badge warn' }, '기획 확인 필요')] : null, t.wordingTbd ? [' ', h('span', { class: 'badge info' }, '문구 미확정')] : null, t.origin === 'matrix' ? [' ', h('span', { class: 'badge gray' }, '매트릭스 빈 칸 보강')] : null, t.origin === 'spec' ? [' ', h('span', { class: 'badge gray' }, `명세 누락 보강 ${t.clause || ''}`)] : null),
    tcDl(t),
    g ? h('div', null, h('h3', { style: 'margin-top:14px' }, `현재 점수 ${g.total}/100`), gradeTable(g)) : null,
    h('h3', { style: 'margin-top:16px' }, '재작성 이력'),
    h('div', { class: 'tl' }, t.history.map((hs, i) => h('div', { class: 'it' },
      h('b', null, hs.phase === 'initial' ? '최초 생성' : hs.phase === 'matrix-add' ? `매트릭스 빈 칸 보강 (${hs.round}회차)` : hs.phase === 'spec-add' ? `명세 누락 보강 (${hs.round}회차)` : `재작성 ${hs.round}회차`), hs.agent ? h('span', { class: 'badge gray', style: 'margin-left:6px' }, `작성 ${hs.agent}`) : null,
      hs.grade ? h('span', { class: `badge ${hs.grade.pass ? 'ok' : 'warn'}`, style: 'margin-left:8px' }, `${hs.grade.agent ? `${hs.grade.agent} 채점 ` : ''}${hs.grade.total}점 ${hs.grade.pass ? '통과' : '미달'}`) : h('span', { class: 'badge gray', style: 'margin-left:8px' }, '채점 전'),
      hs.grade && !hs.grade.pass ? h('div', { class: 'reason' }, [hs.grade.lowAxes.length ? `하한 미달 축: ${hs.grade.lowAxes.join(', ')}` : '', hs.grade.fix ? ` · 수정 방향: ${hs.grade.fix}` : ''].join('')) : null,
      h('details', null, h('summary', { class: 'reason' }, '이 시점의 내용'), tcDl(hs.version))))));
  dlg.showModal();
}

function tcDl(t) {
  return h('dl', { class: 'kv' },
    h('dt', null, '요소'), h('dd', null, t.element || '-'),
    h('dt', null, '전제조건'), h('dd', null, t.precondition || '-'),
    h('dt', null, '테스트 스텝'), h('dd', null, h('pre', { class: 'steps' }, stepText(t.steps))),
    h('dt', null, '예상 결과'), h('dd', null, t.expected || '-'),
    t.priorityReason ? [h('dt', null, '우선순위 근거'), h('dd', null, t.priorityReason)] : null,
    t.confirmNote ? [h('dt', null, '기획 확인'), h('dd', null, t.confirmNote)] : null,
    t.wordingNote ? [h('dt', null, '확인할 문구'), h('dd', null, t.wordingNote)] : null);
}

function gradeTable(g) {
  return h('table', null, h('thead', null, h('tr', null, h('th', null, '기준'), h('th', { class: 'num' }, '점수'), h('th', null, '사유'))),
    h('tbody', null, AXES.map(([k, l]) => h('tr', null, h('td', null, l), scoreCell(g[k], S.cfg.axisFloor), h('td', { class: 'reason' }, g.reasons[k] || '')))));
}

function renderFinal() {
  const root = $('#tab-final');
  root.replaceChildren();
  const tcs = allTcs();
  if (!tcs.length) return root.append(h('div', { class: 'empty' }, '최종 TC가 아직 없습니다.'));
  const f = S.filters;
  const sel = (key, opts) => h('select', { class: 'sel', onchange: (e) => { f[key] = e.target.value; render(); } }, opts.map(([v, l]) => h('option', { value: v, selected: f[key] === v }, l)));
  root.append(h('div', { class: 'filters' },
    sel('finalDomain', [['', '모든 영역'], ...S.domains.map((d) => [d.code, `${d.code} ${d.name}`])]),
    sel('finalPri', [['', '모든 우선순위'], ['P1', 'P1'], ['P2', 'P2'], ['P3', 'P3'], ['P4', 'P4']]),
    sel('finalType', [['', '모든 유형'], ['정상', '정상'], ['비정상', '비정상'], ['경계값', '경계값'], ['성능·보안', '성능·보안']]),
    sel('finalStatus', [['', '모든 상태'], ['pass', '통과'], ['unresolved', '미통과'], ['confirm', '기획 확인 필요'], ['wording', '문구 미확정']]),
    h('span', { style: 'flex:1' }),
    h('button', { class: 'btn', onclick: () => download('tc.md', toMarkdown(), 'text/markdown') }, '마크다운'),
    h('button', { class: 'btn', onclick: () => download('tc.csv', toCsv(), 'text/csv') }, 'CSV'),
    h('button', { class: 'btn', onclick: () => download('tc.json', JSON.stringify(S.domains.map((d) => ({ code: d.code, name: d.name, tcs: d.tcs.map(({ history, ...t }) => t) })), null, 1), 'application/json') }, 'JSON')));
  const rows = filteredFinal(tcs);
  root.append(h('div', { class: 'tw' }, h('table', { class: 'tctable' },
    h('thead', null, h('tr', null, ['TC ID', '기능명', '전제조건', '테스트 스텝', '예상 결과', '우선순위', '유형', '상태'].map((c) => h('th', { class: 'nw' }, c)))),
    h('tbody', null, rows.map((t) => h('tr', { class: 'clk', onclick: () => openDrawer(t.domain, t.id) },
      h('td', null, t.id), h('td', null, t.title, t.needsConfirm ? [' ', h('span', { class: 'badge warn' }, '기획 확인 필요')] : null, t.wordingTbd ? [' ', h('span', { class: 'badge info' }, '문구 미확정')] : null), h('td', null, t.precondition),
      h('td', null, h('pre', { class: 'steps' }, stepText(t.steps))), h('td', null, t.expected),
      h('td', { class: 'nw' }, t.priority), h('td', { class: 'nw' }, t.type), h('td', { class: 'nw' }, statusBadge(t))))))));
  root.append(h('p', { class: 'reason' }, `${rows.length}건 표시 / 전체 ${tcs.length}건`));
}

function filteredFinal(tcs) {
  const f = S.filters;
  return tcs.filter((t) => (!f.finalDomain || t.domain === f.finalDomain) && (!f.finalPri || t.priority === f.finalPri) && (!f.finalType || t.type === f.finalType) &&
    (!f.finalStatus || (f.finalStatus === 'confirm' ? t.needsConfirm : f.finalStatus === 'wording' ? t.wordingTbd : t.status === f.finalStatus)));
}

function download(name, text, mime) {
  const bom = name.endsWith('.csv') ? '﻿' : '';
  const a = h('a', { href: URL.createObjectURL(new Blob([bom + text], { type: `${mime};charset=utf-8` })), download: name });
  document.body.append(a); a.click(); a.remove();
}
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
function toMarkdown() {
  const out = ['# 테스트케이스', ''];
  for (const d of S.domains) {
    if (!d.tcs.length) continue;
    out.push(`## ${d.code} · ${d.name} (${d.tcs.length}건)`, '', '| TC ID | 기능명 | 전제조건 | 테스트 스텝 | 예상 결과 | 우선순위 | 유형 | 상태 |', '|---|---|---|---|---|---|---|---|');
    for (const t of d.tcs) {
      const status = [t.status === 'unresolved' ? `${t.rewriteCount}회 재작성 후 미통과` : STATUS_LABEL[t.status], t.needsConfirm ? '기획 확인 필요' : '', t.wordingTbd ? '문구 미확정' : ''].filter(Boolean).join(' · ');
      out.push(`| ${t.id} | ${cell(t.title)} | ${cell(t.precondition)} | ${cell(stepText(t.steps))} | ${cell(t.expected + (t.confirmNote ? `\n(기획 확인: ${t.confirmNote})` : '') + (t.wordingNote ? `\n(확인할 문구: ${t.wordingNote})` : ''))} | ${t.priority} | ${t.type} | ${status} |`);
    }
    out.push('');
  }
  return out.join('\n');
}
function toCsv() {
  const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const rows = [['TC ID', '영역', '요소', '기능명', '전제조건', '테스트 스텝', '예상 결과', '우선순위', '유형', '상태', '총점', '재작성 횟수', '기획 확인 필요', '문구 미확정'].map(q).join(',')];
  for (const t of allTcs()) rows.push([t.id, t.domainName, t.element, t.title, t.precondition, stepText(t.steps), t.expected, t.priority, t.type, STATUS_LABEL[t.status], t.grade ? t.grade.total : '', t.rewriteCount, t.needsConfirm ? (t.confirmNote || 'Y') : '', t.wordingTbd ? (t.wordingNote || 'Y') : ''].map(q).join(','));
  return rows.join('\r\n');
}

function renderSummary() {
  const root = $('#tab-summary');
  root.replaceChildren();
  if (!S.result) return root.append(h('div', { class: 'empty' }, '실행이 끝나면 요약이 표시됩니다.'));
  const { summary: sm } = S.result;
  const t = sm.totals;
  root.append(h('div', { class: 'cards' },
    stat(t.tcs, '최종 TC'), stat(`${t.firstPassRate}%`, `첫 채점 통과율 (${t.firstPass}/${t.initial})`), stat(t.rewriteTotal, '재작성 총 횟수'),
    stat(t.matrixAdded, '매트릭스로 추가된 TC'), stat(t.unresolved, `${t.maxRounds}회 재작성 후 미통과`), stat(t.needsConfirm, '기획 확인 필요 (동작 미정)'), stat(t.wordingTbd ?? '-', '문구 미확정'), stat(t.gapsLeft, '남은 매트릭스 빈 칸'), t.specRate != null ? stat(`${t.specRate}%`, `명세 조항 커버율 (${t.specCovered}/${t.specClauses})`) : null, t.specAdded != null ? stat(t.specAdded, '명세 점검으로 추가된 TC') : null));
  const dist = (title, obj) => h('div', { class: 'card', style: 'flex:1;min-width:260px' }, h('h3', null, title), Object.entries(obj).map(([k, v]) => h('div', { class: 'dist' }, h('span', { class: 'l' }, k), h('div', { class: 'b' }, h('i', { style: `width:${t.tcs ? (v / t.tcs) * 100 : 0}%` })), h('span', null, v))));
  const ag = S.result.agents; const by = sm.usage.byAgent;
  if (ag && by) root.append(h('div', { class: 'tw' }, h('table', null,
    h('thead', null, h('tr', null, ['에이전트', '담당', '모델', '호출', '입력 토큰', '출력 토큰'].map((c, i) => h('th', { class: i > 2 ? 'num' : '' }, c)))),
    h('tbody', null, [['writer', '요소 추출 · 생성 · 재작성'], ['grader', '채점'], ['checker', '명세 조항 추출 · 대조']].filter(([k]) => ag[k] && by[k]).map(([k, role]) => h('tr', null,
      h('td', null, ag[k].name, ag[k].fromFile ? '' : ' (SKILL.md 대체)'), h('td', null, role), h('td', null, ag[k].model),
      h('td', { class: 'num' }, fmt(by[k].calls)), h('td', { class: 'num' }, fmt(by[k].input)), h('td', { class: 'num' }, fmt(by[k].output))))))));
  root.append(h('div', { class: 'row', style: 'align-items:stretch;margin-bottom:12px' }, dist('유형 분포', t.types), dist('우선순위 분포', t.priorities)));
  root.append(h('div', { class: 'tw' }, h('table', null,
    h('thead', null, h('tr', null, ['영역', 'TC', '정상', '비정상', '경계값', '성능·보안', 'P1', 'P2', 'P3', 'P4', '재작성 회차', '미통과', '기획 확인', '문구 미확정', '빈 칸', '명세 누락'].map((c, i) => h('th', { class: i ? 'num' : '' }, c)))),
    h('tbody', null, sm.rows.map((r) => h('tr', null, h('td', null, `${r.code} · ${r.name}`), [r.total, r.types['정상'], r.types['비정상'], r.types['경계값'], r.types['성능·보안'], r.priorities.P1, r.priorities.P2, r.priorities.P3, r.priorities.P4, r.rounds, r.unresolved, r.needsConfirm, r.wordingTbd ?? '-', r.gaps, r.specGaps ?? '-'].map((v) => h('td', { class: 'num' }, v))))))));
  const un = allTcs().filter((x) => x.status === 'unresolved');
  if (un.length) root.append(h('div', { class: 'card' }, h('h3', null, `${t.maxRounds}회 재작성 후에도 통과하지 못한 TC — 표현이 아니라 명세 문제일 가능성이 큽니다`),
    h('ul', null, un.map((x) => h('li', null, `${x.id} ${x.title}`, x.confirmNote ? ` — ${x.confirmNote}` : (x.grade && x.grade.fix ? ` — ${x.grade.fix}` : ''))))));
  root.append(h('p', { class: 'reason' }, '주의: 작성(tc-writer)과 채점(tc-grader)은 서로 다른 호출·지침으로 분리돼 맥락이 섞이지 않지만, 같은 모델 계열이면 편향이 완전히 사라지지는 않습니다. 통과 판정과 매트릭스 빈 칸은 코드가 계산하고, 축별 점수는 채점 에이전트의 판단입니다. 실제 실행(PASS/FAIL)은 하지 않은 상태입니다.'));
}
const stat = (v, l) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, l));

// ---------- 초기화 ----------
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) switchTab(b.dataset.tab); });
$('#runBtn').addEventListener('click', runLoop);
$('#cancelBtn').addEventListener('click', cancelLoop);
$('#prd').addEventListener('input', () => { $('#prdCount').textContent = `${$('#prd').value.length.toLocaleString('ko-KR')}자`; render(); });
$('#file').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  $('#prd').value = await f.text(); e.target.value = '';
  $('#prd').dispatchEvent(new Event('input'));
});
$('#runsSel').addEventListener('change', async (e) => { if (e.target.value) { try { await loadSaved(e.target.value); } catch (err) { showBanner(err.message, true); } e.target.value = ''; } });
$('#drawer').addEventListener('click', (e) => { if (e.target === $('#drawer')) $('#drawer').close(); });

loadStatus();
loadRuns();
render();
