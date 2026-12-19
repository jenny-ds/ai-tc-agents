'use strict';
// TC 생성 → 채점 → 재작성 루프. 판정(총점/하한선/매트릭스 빈 칸)은 모델이 아니라 코드가 계산한다.
const fs = require('fs');
const path = require('path');
const { runClaude } = require('./claude');

const ROOT = path.resolve(__dirname, '..', '..');
const SKILL_PATH = path.join(ROOT, '.claude', 'skills', 'tc-generator', 'SKILL.md');
const CRITERIA_PATH = path.join(ROOT, 'scoring_criteria.md');
const AGENT_PATHS = {
  writer: path.join(ROOT, '.claude', 'agents', 'tc-writer.md'),
  grader: path.join(ROOT, '.claude', 'agents', 'tc-grader.md'),
  checker: path.join(ROOT, '.claude', 'agents', 'tc-spec-checker.md'),
};
const AGENT_NAMES = { writer: 'tc-writer', grader: 'tc-grader', checker: 'tc-spec-checker' };

const CORE_TYPES = ['정상', '비정상', '경계값'];
const ALL_TYPES = [...CORE_TYPES, '성능·보안'];
const AXES = [
  ['coverage', '커버리지'],
  ['clarity', '명확성'],
  ['feasibility', '실행가능성'],
  ['priority', '우선순위 타당성'],
  ['dedup', '중복/누락 최소화'],
];
const GRADE_CHUNK = 20;
const SPEC_GAP_CAP = 8; // 재작성 1회차에 보강하는 명세 누락 조항 수 상한

// ---------- 스킬/채점기준 문서 로딩 (파일을 고치면 웹에도 그대로 반영) ----------
function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; } }
function section(md, start, end) {
  const s = md.indexOf(start);
  if (s < 0) return '';
  const e = end ? md.indexOf(end, s + start.length) : -1;
  return md.slice(s, e < 0 ? undefined : e).trim();
}
const stripFrontmatter = (md) => md.replace(/^---[\s\S]*?---\s*/, '');

// 웹에서는 도구 없이 한 번에 JSON을 받아야 하므로, 에이전트 지침 뒤에 웹 실행용 안내를 덧붙인다.
const WEB_NOTE = [
  '## 웹 인터페이스 실행 안내 (위 지침보다 우선)',
  '- 이 호출에는 도구가 없다. 필요한 문서(PRD, TC, 채점 기준)는 모두 메시지에 들어 있으니 파일을 읽으려 하지 않는다.',
  "- 출력은 위 지침의 '출력 형식'(마크다운 표) 대신, 사용자 메시지에 적힌 JSON 스키마를 따른다.",
].join('\n');

// 작성/채점 에이전트 정의(.claude/agents/*.md)를 읽는다. 파일이 없으면 SKILL.md의 단계별 지침으로 대신한다.
function loadAgents() {
  const skill = stripFrontmatter(readText(SKILL_PATH));
  const criteria = section(readText(CRITERIA_PATH), '## 1. 커버리지', '## 적용 예시');
  const writerMd = stripFrontmatter(readText(AGENT_PATHS.writer)).trim();
  const graderMd = stripFrontmatter(readText(AGENT_PATHS.grader)).trim();
  const checkerMd = stripFrontmatter(readText(AGENT_PATHS.checker)).trim();
  const writerBody = writerMd || [section(skill, '### 1단계', '### 2단계') || FALLBACK_GENERATE, section(skill, '### 3단계', '### 4단계') || FALLBACK_REWRITE].join('\n\n');
  const graderBody = graderMd || (section(skill, '### 2단계', '### 3단계') || FALLBACK_GRADE);
  return {
    writer: { system: [BASE_SYSTEM, writerBody, WEB_NOTE].join('\n\n'), fromFile: !!writerMd },
    grader: { system: [BASE_SYSTEM, graderBody, criteria ? `## 점수대 판정 기준 (scoring_criteria.md)\n\n${criteria}` : '', WEB_NOTE].filter(Boolean).join('\n\n'), fromFile: !!graderMd },
    checker: { system: [BASE_SYSTEM, checkerMd || FALLBACK_CHECKER, WEB_NOTE].join('\n\n'), fromFile: !!checkerMd },
  };
}
function agentStatus() {
  return { writer: fs.existsSync(AGENT_PATHS.writer), grader: fs.existsSync(AGENT_PATHS.grader), checker: fs.existsSync(AGENT_PATHS.checker) };
}
const FALLBACK_GENERATE = '각 기능 영역을 화면 요소·필드 단위로 쪼개 요소×유형(정상/비정상/경계값) 매트릭스를 채우도록 TC를 작성한다. TC는 전제조건→재현 가능한 단계→검증 가능한 기대 결과를 갖춘다. 명세에 없는 동작은 단정하지 말고 "기획 확인 필요"로 표시한다.';
const FALLBACK_GRADE = '커버리지/명확성/실행가능성/우선순위 타당성/중복·누락 최소화 5개 기준을 각 20점으로 채점하고, 미달 사유를 구체적으로 남긴다.';
const FALLBACK_CHECKER = 'PRD의 명세 조항을 검증 가능한 단위로 뽑아 고정하고, TC 세트와 대조해 대응 TC가 없거나 필요한 유형(정상/비정상/경계값)이 빠진 조항을 찾는다. TC 품질은 보지 않고, TC를 쓰지 않는다.';
const FALLBACK_REWRITE = '기준 미달 TC만 채점 사유를 직접 반영해 재작성한다. 통과한 TC는 건드리지 않는다.';

// ---------- JSON 파싱 ----------
function extractJson(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch (_) {}
  const start = t.indexOf('{');
  if (start < 0) throw new Error('JSON 객체를 찾지 못했습니다');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return JSON.parse(t.slice(start, i + 1)); }
  }
  throw new Error('JSON이 중간에 끊겼습니다(출력 길이 초과 가능)');
}

const BASE_SYSTEM = [
  '당신은 숙련된 QA 엔지니어다. 한국어로 작성한다.',
  '출력은 반드시 하나의 JSON 객체만 낸다. 코드펜스, 머리말, 설명 문장을 붙이지 않는다.',
  'PRD에 없는 정책·수치·문구를 지어내지 않는다. 동작 자체가 정해지지 않았으면 needsConfirm=true와 confirmNote(정해지지 않은 동작)를 쓴다.',
  '동작은 정해져 있고 화면 문구만 정해지지 않았으면 needsConfirm 대신 wordingTbd=true와 wordingNote(확인할 문구)를 쓰고, 예상 결과는 문구 없이 관찰 가능한 조건(무엇이 어디에 뜨고 무엇이 막히는지)으로 쓴다.',
].join('\n');

// ---------- 유틸 ----------
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
const str = (v) => (v == null ? '' : String(v)).trim();
const normType = (v) => {
  const s = str(v);
  if (/경계/.test(s)) return '경계값';
  if (/비정상|negative|예외/i.test(s)) return '비정상';
  if (/성능|보안|perf|sec/i.test(s)) return '성능·보안';
  return '정상';
};
const stripNum = (s) => str(s).replace(/^\s*(?:\(?\d{1,2}\s*[.)\]:：](?!\d)|[\u2460-\u2473])\s*/, '').trim();
const normPriority = (v) => { const m = str(v).toUpperCase().match(/P[1-4]/); return m ? m[0] : 'P2'; };

function normalizeTc(raw, domain) {
  const steps = (Array.isArray(raw.steps) ? raw.steps : str(raw.steps).split(/\n+/)).map(stripNum).filter(Boolean);
  return {
    element: matchElement(domain, str(raw.element)),
    type: normType(raw.type),
    title: str(raw.title),
    precondition: str(raw.precondition),
    steps,
    expected: str(raw.expected),
    priority: normPriority(raw.priority),
    priorityReason: str(raw.priorityReason),
    needsConfirm: !!raw.needsConfirm,
    confirmNote: str(raw.confirmNote),
    wordingTbd: !!raw.wordingTbd,
    wordingNote: str(raw.wordingNote),
  };
}
function matchElement(domain, name) {
  const els = domain.elements.map((e) => e.name);
  if (els.includes(name)) return name;
  const loose = els.find((e) => name && (e.includes(name) || name.includes(e)));
  return loose || (name ? name : '(미분류)');
}

// 요소 × 유형 매트릭스(코드 계산)
function computeMatrix(domain) {
  const cells = [];
  const gaps = [];
  for (const el of domain.elements) {
    const row = { element: el.name, kind: el.kind || '', required: el.required, counts: {} };
    for (const ty of CORE_TYPES) {
      const n = domain.tcs.filter((t) => t.element === el.name && t.type === ty).length;
      row.counts[ty] = n;
      if (el.required.includes(ty) && n === 0) gaps.push({ element: el.name, type: ty });
    }
    cells.push(row);
  }
  const unassigned = domain.tcs.filter((t) => !domain.elements.some((e) => e.name === t.element) && t.type !== '성능·보안');
  return { cells, gaps, unassigned: unassigned.length };
}

function gradeTotal(g) { return AXES.reduce((s, [k]) => s + g[k], 0); }
function judge(g, cfg) {
  const total = gradeTotal(g);
  const low = AXES.filter(([k]) => g[k] < cfg.axisFloor).map(([, label]) => label);
  return { total, pass: total >= cfg.passTotal && low.length === 0, lowAxes: low };
}

// ---------- 메인 ----------
async function runPipeline({ config, emit, signal }) {
  const cfg = {
    writerModel: config.writerModel || config.model || 'sonnet',
    graderModel: config.graderModel || config.model || 'sonnet',
    checkerModel: config.checkerModel || config.graderModel || config.model || 'sonnet',
    maxRounds: clampInt(config.maxRounds ?? 5, 1, 8),
    passTotal: clampInt(config.passTotal ?? 80, 1, 100),
    axisFloor: clampInt(config.axisFloor ?? 12, 0, 20),
    concurrency: clampInt(config.concurrency ?? 2, 1, 4),
    scope: str(config.scope),
  };
  const prd = str(config.prd);
  const agents = loadAgents();
  const usage = { calls: 0, input: 0, output: 0, cacheRead: 0, byAgent: { writer: { calls: 0, input: 0, output: 0 }, grader: { calls: 0, input: 0, output: 0 }, checker: { calls: 0, input: 0, output: 0 } } };
  const log = (level, msg) => emit({ type: 'log', level, msg, at: Date.now() });
  const src = (a) => (agents[a].fromFile ? '' : ' (에이전트 파일 없음 → SKILL.md 지침 사용)');
  log('info', `작성 에이전트 ${AGENT_NAMES.writer}${src('writer')} · ${cfg.writerModel} / 채점 에이전트 ${AGENT_NAMES.grader}${src('grader')} · ${cfg.graderModel} / 명세 점검 에이전트 ${AGENT_NAMES.checker}${src('checker')} · ${cfg.checkerModel}`);

  // agent: 'writer' | 'grader'. 호출마다 새 프로세스라 작성과 채점의 맥락이 섞이지 않는다.
  async function ask(label, agent, prompt, validate) {
    const { system } = agents[agent];
    const model = { writer: cfg.writerModel, grader: cfg.graderModel, checker: cfg.checkerModel }[agent];
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal.aborted) throw new Error('중단됨');
      log('info', `${label} — ${AGENT_NAMES[agent]} 호출${attempt > 1 ? ' (재시도)' : ''}`);
      const p = attempt > 1 ? `${prompt}\n\n[주의] 직전 응답이 올바른 JSON이 아니었습니다(${lastErr.message}). 설명 없이 JSON 객체 하나만 출력하세요.` : prompt;
      const res = await runClaude({ system, prompt: p, model, signal });
      usage.calls++;
      usage.input += res.usage.input_tokens || 0;
      usage.output += res.usage.output_tokens || 0;
      usage.cacheRead += res.usage.cache_read_input_tokens || 0;
      const ua = usage.byAgent[agent];
      ua.calls++;
      ua.input += (res.usage.input_tokens || 0) + (res.usage.cache_read_input_tokens || 0);
      ua.output += res.usage.output_tokens || 0;
      try {
        const obj = extractJson(res.text);
        validate(obj);
        return obj;
      } catch (e) { lastErr = e; log('warn', `${label} — 응답 파싱 실패: ${e.message}`); }
    }
    throw new Error(`${label} 실패: ${lastErr.message}`);
  }

  // 1) 영역·요소 추출
  emit({ type: 'stage', stage: 'extract', msg: 'PRD에서 기능 영역과 화면 요소를 추출하는 중' });
  const ext = await ask('요소 추출', 'writer',
    `# PRD\n${prd}\n\n# 대상 범위\n${cfg.scope || '전체 기능'}\n\n` +
    `위 PRD를 기능 영역(도메인)으로 나누고, 각 영역의 화면 요소·필드를 목록으로 뽑아라. 영역 단위가 아니라 요소 단위여야 한다.\n` +
    `규칙:\n- code: 영문 대문자 2~8자(예: JOIN, SEARCH). 영역 이름은 name.\n- elements[].required: 그 요소에 반드시 있어야 하는 유형. "정상"은 항상 포함, "비정상"은 입력검증/권한/중복/오류 상황이 있을 때, "경계값"은 PRD에 글자수·횟수·시간·개수 같은 수치 제한이 있을 때만 넣는다.\n- 비기능(성능·보안) 요구사항이 있으면 code PERF 영역으로 따로 둔다(요소는 요구사항 단위).\n- 영역은 최대 12개, 영역당 요소는 최대 14개.\n- policyGaps: PRD가 정하지 않아 기획 확인이 필요한 항목(문장 목록).\n\n` +
    `JSON 스키마:\n{"domains":[{"code":"JOIN","name":"회원가입","elements":[{"name":"이메일 입력","kind":"입력필드","required":["정상","비정상"]}]}],"policyGaps":["..."]}`,
    (o) => { if (!Array.isArray(o.domains) || !o.domains.length) throw new Error('domains가 비어 있음'); });

  const used = new Set();
  const domains = ext.domains.slice(0, 12).map((d, i) => {
    let code = str(d.code).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8) || `DOM${i + 1}`;
    while (used.has(code)) code += 'X';
    used.add(code);
    const elements = (Array.isArray(d.elements) ? d.elements : []).slice(0, 14).map((e) => ({
      name: str(e.name) || '(이름없음)',
      kind: str(e.kind),
      required: [...new Set(['정상', ...(Array.isArray(e.required) ? e.required.map(normType).filter((t) => CORE_TYPES.includes(t)) : [])])],
    }));
    return { code, name: str(d.name) || code, elements, tcs: [], seq: 0, state: 'queued', round: 0, error: null, spec: null };
  });
  const domainsRef = domains;
  const policyGaps = Array.isArray(ext.policyGaps) ? ext.policyGaps.map(str).filter(Boolean) : [];
  emit({ type: 'domains', policyGaps, domains: domains.map(({ code, name, elements }) => ({ code, name, elements })) });

  const snapshot = (d, phase) => {
    const m = computeMatrix(d);
    emit({ type: 'snapshot', code: d.code, state: d.state, round: d.round, phase, tcs: d.tcs, matrix: m, spec: d.spec, elements: d.elements });
  };
  const nextId = (d) => `${d.code}-${String(++d.seq).padStart(3, '0')}`;
  const tcBrief = (t) => ({ id: t.id, element: t.element, type: t.type, title: t.title, precondition: t.precondition, steps: t.steps, expected: t.expected, priority: t.priority, needsConfirm: t.needsConfirm, confirmNote: t.confirmNote, wordingTbd: t.wordingTbd, wordingNote: t.wordingNote });

  // 명세 점검 ① 조항 추출: 실행 전체에서 한 번만 한다.
  // 영역마다 따로 뽑으면 (a) 대상 범위 전체 조항을 영역마다 중복으로 뽑거나 (b) 영역 경계에 걸친 조항이 어느 영역에서도 빠질 수 있다.
  // 그래서 대상 범위 전체 조항을 한 번 뽑고, 조항마다 소관 영역을 하나씩 배정해 빠지는 조항이 없게 한다.
  // 작성 에이전트의 요소 목록·TC는 넘기지 않는다(독립 점검). 영역은 코드와 이름만 준다.
  async function extractClausesAll(domains) {
    for (const d of domains) { d.state = 'spec'; snapshot(d, 'spec-extract'); }
    emit({ type: 'stage', stage: 'spec', msg: '명세 조항 추출 — 대상 범위 전체 1회 (tc-spec-checker)' });
    const domList = domains.map((d) => ({ code: d.code, name: d.name }));
    const res = await ask('명세 조항 추출', 'checker',
      `# PRD\n${prd}\n\n# 대상 범위\n${cfg.scope || '전체 기능'}\n\n# 영역 목록(조항을 배정할 곳)\n${JSON.stringify(domList)}\n\n` +
      `대상 범위에 해당하는 PRD 조항을 빠짐없이, 검증 가능한 단위로 뽑아라. 한 문장에 조건이 둘이면 조항도 둘이다. PRD에 없는 조항은 만들지 않는다.\n` +
      `조항마다 domain에 위 영역 목록의 code 중 가장 알맞은 것 하나를 반드시 적는다. 두 영역에 걸치면 그 조건을 실제로 검증하게 될 화면의 영역을 고른다.\n` +
      `types: 정상은 항상, 비정상은 조건을 어기는 입력·상황이 있을 수 있을 때, 경계값은 글자 수·횟수·시간·개수 같은 수치 조건이 있을 때만.\n\n` +
      `JSON 스키마:\n{"clauses":[{"text":"인증번호 재발송 1일 최대 5회","source":"3.1.4","types":["정상","비정상","경계값"],"domain":"${domains[0].code}"}]}`,
      (o) => { if (!Array.isArray(o.clauses) || !o.clauses.length) throw new Error('clauses가 비어 있음'); });
    const codes = new Set(domains.map((d) => d.code));
    for (const d of domains) d.spec = { clauses: [], coverage: [], gaps: [], checks: 0 };
    let n = 0, fallback = 0;
    for (const c of res.clauses.slice(0, 120)) {
      const text = str(c.text); if (!text) continue;
      let code = str(c.domain).toUpperCase();
      if (!codes.has(code)) { code = domains[0].code; fallback++; }
      const d = domains.find((x) => x.code === code);
      d.spec.clauses.push({ id: `C-${String(++n).padStart(2, '0')}`, text, source: str(c.source), types: [...new Set(['정상', ...(Array.isArray(c.types) ? c.types.map(normType).filter((t) => CORE_TYPES.includes(t)) : [])])] });
    }
    for (const d of domains) { d.state = 'queued'; snapshot(d, 'spec-extracted'); }
    log('info', `명세 조항 ${n}개 고정 — ${domains.map((d) => `${d.code} ${d.spec.clauses.length}`).join(', ')}${fallback ? ` (영역 미지정 ${fallback}개는 ${domains[0].code}에 배정)` : ''}`);
  }

  // 명세 점검 ② 대조: 조항↔TC 대응은 에이전트가 판단하고, 빠진 유형은 코드가 대응 TC의 유형으로 계산한다.
  async function checkSpec(d) {
    if (!d.spec || !d.spec.clauses.length) return;
    d.state = 'spec'; snapshot(d, 'spec-check');
    emit({ type: 'stage', stage: 'spec', code: d.code, msg: `[${d.code}] 명세 대조 (tc-spec-checker)` });
    // 조항이 배정된 영역과 실제 TC가 쓰인 영역이 다를 수 있으므로, 다른 영역의 현재 TC도 함께 대조한다(중복 TC 방지).
    const allTcs = domainsRef.flatMap((x) => x.tcs);
    const brief = allTcs.map((t) => ({ id: t.id, element: t.element, type: t.type, title: t.title, steps: t.steps, expected: t.expected }));
    const res = await ask(`[${d.code}] 명세 대조`, 'checker',
      `# 조항 목록(고정)\n${JSON.stringify(d.spec.clauses.map(({ id, text, source }) => ({ id, text, source })))}\n\n# TC 세트\n${JSON.stringify(brief)}\n\n` +
      `TC 세트에는 다른 영역의 TC도 들어 있다. 조항마다 그 조항의 핵심 조건을 실제로 검증하는 TC ID를 영역과 상관없이 모두 적어라. 제목만 보지 말고 스텝과 기대 결과까지 보고 판단한다. 억지로 끼워 맞추지 않는다. 대응 TC가 없으면 빈 배열.\n\n` +
      `JSON 스키마:\n{"mapping":[{"id":"C-01","tcs":["${d.code}-001"]}]}`,
      (o) => { if (!Array.isArray(o.mapping)) throw new Error('mapping이 없음'); });
    const byClause = new Map(res.mapping.map((m) => [str(m.id), Array.isArray(m.tcs) ? m.tcs.map(str) : []]));
    const byId = new Map(allTcs.map((t) => [t.id, t]));
    d.spec.coverage = d.spec.clauses.map((c) => {
      const tcs = (byClause.get(c.id) || []).filter((id) => byId.has(id));
      const covered = new Set(tcs.map((id) => byId.get(id).type));
      return { ...c, tcs, missing: c.types.filter((ty) => !covered.has(ty)) };
    });
    d.spec.gaps = d.spec.coverage.filter((c) => c.missing.length).map((c) => ({ clause: c.id, text: c.text, source: c.source, missing: c.missing }));
    d.spec.checks++;
    log(d.spec.gaps.length ? 'warn' : 'ok', `[${d.code}] 명세 대조 — 조항 ${d.spec.clauses.length}개 중 누락 ${d.spec.gaps.length}개`);
  }

  // 2) 영역별 루프
  async function processDomain(d) {
    const dom = { code: d.code, name: d.name, elements: d.elements };
    try {
      // 생성
      d.state = 'generating'; snapshot(d, 'start');
      emit({ type: 'stage', stage: 'generate', code: d.code, msg: `[${d.code}] TC 생성 (tc-writer)` });
      const gen = await ask(`[${d.code}] 생성`, 'writer',
        `# PRD\n${prd}\n\n# 대상 영역\n${JSON.stringify(dom, null, 1)}\n\n` +
        `이 영역의 TC를 작성하라.\n규칙:\n- elements의 모든 요소에 대해 required에 적힌 유형마다 최소 1개 TC를 만든다(빈 칸 금지). 필요하면 더 만든다.\n- element 값은 위 목록의 name과 글자 그대로 같아야 한다. 요소가 아닌 성능·보안 요구사항 TC는 type을 "성능·보안"으로 한다.\n- 전제조건, 재현 단계(steps 배열의 각 항목은 번호 없이 문장만 쓴다. 번호는 화면이 붙인다. 구체적 입력값 예시 포함), 화면에 보이는 문구·상태값·수치로 쓴 기대 결과를 갖춘다. "적절히/빠르게" 같은 모호한 표현 금지. PRD에 없는 문구는 따옴표로 지어 쓰지 말고 문구 미확정(wordingTbd)으로 표시한다.\n- priority는 P1(블로커: 데이터 정합성·보안·핵심 흐름)/P2/P3/P4, priorityReason에 한 줄 근거.\n\n` +
        `JSON 스키마:\n{"tcs":[{"element":"","type":"정상|비정상|경계값|성능·보안","title":"","precondition":"","steps":["",""],"expected":"","priority":"P1","priorityReason":"","needsConfirm":false,"confirmNote":"","wordingTbd":false,"wordingNote":""}]}`,
        (o) => { if (!Array.isArray(o.tcs) || !o.tcs.length) throw new Error('tcs가 비어 있음'); });
      d.tcs = gen.tcs.map((raw) => {
        const t = normalizeTc(raw, d);
        return { id: nextId(d), ...t, origin: 'initial', status: 'pending', rewriteCount: 0, grade: null, history: [{ round: 0, phase: 'initial', agent: AGENT_NAMES.writer, version: tcBrief({ id: '', ...t }), grade: null }] };
      });
      snapshot(d, 'generated');
      await checkSpec(d);

      // 채점-재작성 반복
      for (;;) {
        if (signal.aborted) throw new Error('중단됨');
        await gradePending(d, dom);
        if (d.tcs.some((t) => t.status === 'pending')) continue; // 채점 누락분은 한 번 더 채점

        // 한도 소진: TC당 재작성 N회, 영역 단위로도 N회차를 넘기지 않는다(무한 루프 방지)
        for (const t of d.tcs) if (t.status === 'fail' && (t.rewriteCount >= cfg.maxRounds || d.round >= cfg.maxRounds)) { t.status = 'unresolved'; }
        const failing = d.tcs.filter((t) => t.status === 'fail');
        const gaps = computeMatrix(d).gaps;
        const specGaps = d.spec ? d.spec.gaps.slice(0, SPEC_GAP_CAP) : []; // 한 번에 너무 많이 보강하면 출력이 길어진다. 나머지는 다음 회차에
        const specGapTotal = d.spec ? d.spec.gaps.length : 0;
        const canFill = d.round < cfg.maxRounds;
        // 명세 누락만 남았는데 직전 회차 보강 후에도 줄지 않았으면 더 반복하지 않는다(호출 낭비 방지). 남은 누락은 결과에 그대로 보고한다.
        if (!failing.length && !gaps.length && specGaps.length && d.lastSpecGapTotal != null && specGapTotal >= d.lastSpecGapTotal) {
          log('warn', `[${d.code}] 명세 누락 ${specGapTotal}건이 보강 후에도 줄지 않아 반복 중단 — 결과에 남김`);
          break;
        }
        d.lastSpecGapTotal = specGapTotal;
        if (!failing.length && !((gaps.length || specGaps.length) && canFill)) break;

        d.round++;
        d.state = 'rewriting'; snapshot(d, 'rewriting');
        emit({ type: 'stage', stage: 'rewrite', code: d.code, msg: `[${d.code}] 재작성 ${d.round}회차 (tc-writer · 미달 ${failing.length}건, 매트릭스 빈 칸 ${gaps.length}건, 명세 누락 ${canFill ? specGaps.length : 0}건${specGapTotal > specGaps.length ? `/전체 ${specGapTotal}건` : ''})` });
        await rewrite(d, dom, failing, canFill ? gaps : [], canFill ? specGaps : []);
        snapshot(d, 'rewritten');
        if (specGaps.length && canFill) await checkSpec(d); // 보강했으면 다시 대조
      }
      d.state = 'done';
      snapshot(d, 'done');
      const un = d.tcs.filter((t) => t.status === 'unresolved').length;
      log(un ? 'warn' : 'ok', `[${d.code}] 완료 — TC ${d.tcs.length}건${un ? `, 미통과 ${un}건` : ''}`);
    } catch (e) {
      d.state = 'error'; d.error = e.message;
      snapshot(d, 'error');
      log('error', `[${d.code}] ${e.message}`);
      if (e.message === '중단됨') throw e;
    }
  }

  async function gradePending(d, dom) {
    const pending = d.tcs.filter((t) => t.status === 'pending');
    if (!pending.length) return;
    d.state = 'grading'; snapshot(d, 'grading');
    emit({ type: 'stage', stage: 'grade', code: d.code, msg: `[${d.code}] 채점 ${pending.length}건 (tc-grader)` });
    const matrix = computeMatrix(d);
    const done = d.tcs.filter((t) => t.status !== 'pending').map((t) => ({ id: t.id, element: t.element, type: t.type, title: t.title }));
    for (let i = 0; i < pending.length; i += GRADE_CHUNK) {
      const chunk = pending.slice(i, i + GRADE_CHUNK);
      const res = await ask(`[${d.code}] 채점 ${i / GRADE_CHUNK + 1}`, 'grader',
        `# 영역\n${JSON.stringify(dom, null, 1)}\n\n# 요소×유형 매트릭스(작성 에이전트의 주장이 아니라 TC 목록에서 코드가 직접 센 값. 채점의 근거로 사용)\n${JSON.stringify(matrix.cells.map((c) => ({ element: c.element, required: c.required, counts: c.counts })))}\n빈 칸(필수인데 TC 0개): ${JSON.stringify(matrix.gaps)}\n\n` +
        `# 이미 통과·확정된 TC(참고용, 채점 대상 아님 — 중복 판단에만 사용)\n${JSON.stringify(done)}\n\n# 채점 대상 TC\n${JSON.stringify(chunk.map(tcBrief))}\n\n` +
        `각 TC를 5개 기준(각 0~20 정수)으로 채점하라. 감으로 점수를 매기지 말고 점수대 표의 판정 기준에 맞춰라. 커버리지는 그 TC가 속한 요소의 매트릭스 칸 상태를 근거로 한다.\n` +
        `18점 이상은 다른 사람이 채점해도 같은 판정이 나오는 경우에만 준다. 점수가 16 미만인 축은 reasons에 구체적 사유를, fix에는 무엇을 어떻게 고칠지 한 줄로 적는다. 통과 여부는 판단하지 마라(코드가 계산한다).\n\n` +
        `JSON 스키마:\n{"grades":[{"id":"${d.code}-001","coverage":0,"clarity":0,"feasibility":0,"priority":0,"dedup":0,"reasons":{"coverage":"","clarity":"","feasibility":"","priority":"","dedup":""},"fix":""}]}`,
        (o) => { if (!Array.isArray(o.grades)) throw new Error('grades가 없음'); });
      const byId = new Map(res.grades.map((g) => [str(g.id), g]));
      for (const t of chunk) {
        const g = byId.get(t.id);
        if (!g) { t.status = 'pending'; log('warn', `[${d.code}] ${t.id} 채점 누락 — 다음 라운드에 다시 채점`); continue; }
        const grade = { fix: str(g.fix), reasons: {}, agent: AGENT_NAMES.grader };
        for (const [k] of AXES) { grade[k] = clampInt(g[k], 0, 20); grade.reasons[k] = str(g.reasons && g.reasons[k]); }
        const j = judge(grade, cfg);
        Object.assign(grade, j);
        t.grade = grade;
        t.status = j.pass ? 'pass' : 'fail';
        t.history[t.history.length - 1].grade = grade;
      }
      snapshot(d, 'graded');
    }
    // 채점이 누락돼 계속 pending이면 무한루프 방지: 한 번 더 시도 후 미통과 처리
    for (const t of d.tcs) if (t.status === 'pending') { t.pendingMiss = (t.pendingMiss || 0) + 1; if (t.pendingMiss >= 2) { t.status = 'unresolved'; t.grade = null; } }
  }

  async function rewrite(d, dom, failing, gaps, specGaps) {
    const res = await ask(`[${d.code}] 재작성 ${d.round}회차`, 'writer',
      `# PRD\n${prd}\n\n# 영역\n${JSON.stringify(dom, null, 1)}\n\n` +
      `# 재작성 대상(기준 미달 TC와 채점 결과)\n${JSON.stringify(failing.map((t) => ({ ...tcBrief(t), 점수: { 커버리지: t.grade.coverage, 명확성: t.grade.clarity, 실행가능성: t.grade.feasibility, 우선순위: t.grade.priority, 중복누락: t.grade.dedup, 합계: t.grade.total }, 낮은축: t.grade.lowAxes, 사유: t.grade.reasons, 수정방향: t.grade.fix })))}\n\n` +
      `# 매트릭스 빈 칸(이 칸을 채우는 TC를 additions에 새로 작성)\n${JSON.stringify(gaps)}\n\n` +
      `# 명세 누락(tc-spec-checker 보고: PRD 조항 중 대응 TC가 없거나 유형이 빠진 것. 빠진 유형마다 TC를 additions에 작성하고 clause에 조항 ID를 적는다. element는 기존 요소 이름을 쓰되 맞는 요소가 없으면 새 요소 이름을 쓴다)\n${JSON.stringify(specGaps)}\n\n` +
      `규칙:\n- rewrites: 재작성 대상 TC를 같은 id로 다시 쓴다. 채점 사유를 직접 반영한다(모호한 표현은 구체 문구·수치·상태값으로 교체, 입력값 예시 보강).\n- 동작 자체가 PRD에 없어 기대 결과를 확정할 수 없으면 정책을 지어내지 말고 needsConfirm=true, confirmNote에 미정 동작을 쓰고, 기대 결과는 가정 분기를 명시해 쓴다.\n- 동작은 정해졌고 문구만 없으면(사유가 \"정확한 문구 없음\"이어도) 문구를 지어내지 말고 wordingTbd=true로 두고, 무엇이 어디에 뜨고 무엇이 막히는지 관찰 가능한 조건을 보강한다. \"또는 유사한 문구\" 같은 표현은 쓰지 않는다.\n- additions: 매트릭스 빈 칸과 명세 누락마다 TC를 새로 작성한다(없으면 빈 배열).\n- 통과한 TC는 건드리지 않는다.\n\n` +
      `JSON 스키마:\n{"rewrites":[{"id":"","element":"","type":"","title":"","precondition":"","steps":[""],"expected":"","priority":"P1","priorityReason":"","needsConfirm":false,"confirmNote":"","wordingTbd":false,"wordingNote":""}],"additions":[{"clause":"","element":"","type":"","title":"","precondition":"","steps":[""],"expected":"","priority":"P2","priorityReason":"","needsConfirm":false,"confirmNote":"","wordingTbd":false,"wordingNote":""}]}`,
      (o) => { if (!Array.isArray(o.rewrites) && !Array.isArray(o.additions)) throw new Error('rewrites/additions가 없음'); });
    const byId = new Map((res.rewrites || []).map((r) => [str(r.id), r]));
    for (const t of failing) {
      t.rewriteCount++;
      const raw = byId.get(t.id);
      if (raw) {
        const n = normalizeTc({ ...raw, element: raw.element || t.element, type: raw.type || t.type }, d);
        Object.assign(t, n);
      } else log('warn', `[${d.code}] ${t.id} 재작성 응답 누락 — 같은 내용으로 다음 회차에 재채점`);
      t.status = 'pending';
      t.grade = null;
      t.history.push({ round: d.round, phase: 'rewrite', agent: AGENT_NAMES.writer, version: tcBrief(t), grade: null });
    }
    // 추가 TC는 매트릭스 빈 칸 또는 명세 누락에 해당하는 것만 받는다(칸·조항 유형당 최대 2건)
    const room = new Map(gaps.map((g) => [`${g.element}\u0000${g.type}`, 2]));
    const specRoom = new Map(specGaps.flatMap((g) => g.missing.map((ty) => [`${g.clause}\u0000${ty}`, 2])));
    for (const raw of res.additions || []) {
      const clause = str(raw.clause).toUpperCase();
      const n = normalizeTc(raw, d);
      if (!n.title && !n.expected) continue;
      const key = `${n.element}\u0000${n.type}`;
      const sKey = `${clause}\u0000${n.type}`;
      let origin;
      if (room.get(key)) { room.set(key, room.get(key) - 1); origin = 'matrix'; }
      else if (specRoom.get(sKey)) {
        specRoom.set(sKey, specRoom.get(sKey) - 1); origin = 'spec';
        // 작성 에이전트가 빠뜨렸던 요소면 요소 목록에도 추가해 매트릭스에 나타나게 한다.
        if (!d.elements.some((e) => e.name === n.element)) {
          const c = d.spec.clauses.find((x) => x.id === clause);
          d.elements.push({ name: n.element, kind: '명세 점검으로 추가', required: c ? c.types : ['정상'] });
          log('info', `[${d.code}] 명세 점검으로 요소 추가: ${n.element}`);
        }
      } else { log('warn', `[${d.code}] 빈 칸·명세 누락이 아닌 추가 TC 무시: ${n.element}/${n.type}${clause ? ` (${clause})` : ''}`); continue; }
      d.tcs.push({ id: nextId(d), ...n, clause: origin === 'spec' ? clause : '', origin, status: 'pending', rewriteCount: 0, grade: null, history: [{ round: d.round, phase: origin === 'spec' ? 'spec-add' : 'matrix-add', agent: AGENT_NAMES.writer, version: tcBrief({ id: '', ...n }), grade: null }] });
    }
  }

  try { await extractClausesAll(domains); }
  catch (e) { if (e.message === '중단됨') throw e; for (const d of domains) { d.spec = null; d.state = 'queued'; } log('warn', `명세 조항 추출 실패 — 명세 점검 없이 진행: ${e.message}`); }

  // 영역 병렬 처리(동시 N개)
  const queue = [...domains];
  const workers = Array.from({ length: Math.min(cfg.concurrency, queue.length) }, async () => {
    while (queue.length) { const d = queue.shift(); await processDomain(d); }
  });
  await Promise.all(workers);

  // 3) 요약
  const summary = buildSummary(domains, cfg, usage);
  return {
    config: { writerModel: cfg.writerModel, graderModel: cfg.graderModel, checkerModel: cfg.checkerModel, maxRounds: cfg.maxRounds, passTotal: cfg.passTotal, axisFloor: cfg.axisFloor, scope: cfg.scope },
    agents: { writer: { name: AGENT_NAMES.writer, model: cfg.writerModel, fromFile: agents.writer.fromFile }, grader: { name: AGENT_NAMES.grader, model: cfg.graderModel, fromFile: agents.grader.fromFile }, checker: { name: AGENT_NAMES.checker, model: cfg.checkerModel, fromFile: agents.checker.fromFile } },
    policyGaps,
    domains: domains.map((d) => ({ code: d.code, name: d.name, elements: d.elements, state: d.state, error: d.error, rounds: d.round, tcs: d.tcs, matrix: computeMatrix(d), spec: d.spec })),
    summary,
  };
}

function buildSummary(domains, cfg, usage) {
  const rows = domains.map((d) => {
    const tcs = d.tcs;
    const cnt = (f) => tcs.filter(f).length;
    return {
      code: d.code, name: d.name, total: tcs.length,
      types: Object.fromEntries(ALL_TYPES.map((ty) => [ty, cnt((t) => t.type === ty)])),
      priorities: Object.fromEntries(['P1', 'P2', 'P3', 'P4'].map((p) => [p, cnt((t) => t.priority === p)])),
      rounds: d.round, unresolved: cnt((t) => t.status === 'unresolved'),
      needsConfirm: cnt((t) => t.needsConfirm), wordingTbd: cnt((t) => t.wordingTbd), gaps: computeMatrix(d).gaps.length, error: d.error,
      specClauses: d.spec ? d.spec.clauses.length : null,
      specCovered: d.spec && d.spec.checks ? d.spec.clauses.length - d.spec.gaps.length : null,
      specGaps: d.spec && d.spec.checks ? d.spec.gaps.length : null,
      specAdded: cnt((t) => t.origin === 'spec'),
    };
  });
  const all = domains.flatMap((d) => d.tcs);
  const initial = all.filter((t) => t.origin === 'initial');
  const firstPass = initial.filter((t) => t.history[0].grade && t.history[0].grade.pass).length;
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  return {
    rows,
    totals: {
      tcs: all.length, initial: initial.length, matrixAdded: all.filter((t) => t.origin === 'matrix').length,
      firstPass, firstPassRate: initial.length ? Math.round((firstPass / initial.length) * 1000) / 10 : 0,
      rewriteTotal: all.reduce((s, t) => s + t.rewriteCount, 0), unresolved: sum('unresolved'),
      needsConfirm: sum('needsConfirm'), wordingTbd: sum('wordingTbd'), gapsLeft: sum('gaps'),
      specClauses: sum('specClauses'), specCovered: sum('specCovered'), specGapsLeft: sum('specGaps'), specAdded: sum('specAdded'),
      specRate: sum('specClauses') ? Math.round((sum('specCovered') / sum('specClauses')) * 1000) / 10 : null,
      types: Object.fromEntries(ALL_TYPES.map((ty) => [ty, all.filter((t) => t.type === ty).length])),
      priorities: Object.fromEntries(['P1', 'P2', 'P3', 'P4'].map((p) => [p, all.filter((t) => t.priority === p).length])),
      maxRounds: cfg.maxRounds,
    },
    usage,
  };
}

module.exports = { runPipeline, AXES, agentStatus };
