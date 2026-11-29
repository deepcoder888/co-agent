import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture, put, jsonl } from './fixtures/helpers.mjs';
import { qualityBooks, qualityAnswer, sourceQuote, discussionOutput, synthesisOutput } from './fixtures/room-quality.mjs';
import { childAnswers, verifySynthesis } from '../src/concepts/verify.mjs';
import { transcriptState, restoreTranscripts, shuffled, anonymousParticipants, restoreNames } from '../src/rooms/transcript.mjs';
import { rankBooks, tokens, candidatesFor } from '../src/rooms/candidates.mjs';
import { clarifyRoom, validateClarify, validateClarifications } from '../src/rooms/clarify.mjs';
import { readSettings, writeSettings } from '../src/settings.mjs';
import { loadConfig } from '../src/config.mjs';
import { createSeminars } from '../src/seminars/index.mjs';
import { createConsults } from '../src/consults/index.mjs';
import { seminarPrompt, seminarSynthesisPrompt, mergeSeminarSynthesis } from '../src/seminars/runner.mjs';
import { consultPrompt, consultSynthesisPrompt, mergeConsultSynthesis } from '../src/consults/runner.mjs';
import { seminarMarkdown } from '../src/seminars/think.mjs';
import { createApp } from '../src/server.mjs';

const at = '2026-11-29T00:00:00.000Z';
const books = qualityBooks.slice(0, 3), names = books.map(b => b.name);
const configRecord = kind => ({ [kind + 'Id']: 'quality-id', createdAt: at, input: '怎样观察？', situation: '怎样观察？', mode: 'auto', options: null, catalog: books,
  discussion: restoreDiscussion(kind), synthesisRunId: 'attempt-id' });
function restoreDiscussion(kind) {
  const d = discussionOutput(qualityAnswer(kind)), key = kind === 'seminar' ? 'perAgent' : 'perLens';
  d[key] = restoreTranscripts(d[key], new Map(d[key].map(p => [p.agent, { text: p.analysis }]))); return d;
}
for (const kind of ['seminar', 'consult']) test('v054 ' + kind + ' synthesis prompt snapshot and anonymous metadata', async () => {
  const r = configRecord(kind), prompt = (kind === 'seminar' ? seminarSynthesisPrompt : consultSynthesisPrompt)(r, 'Alex');
  const saved = await fs.readFile(`test/fixtures/templates/v0.54-${kind}-synthesis-prompt.txt`, 'utf8');
  assert.equal(prompt + '\n', saved.replaceAll('\r\n', '\n'));
  const data = JSON.parse(prompt.split('参加者数据：')[1]);
  assert.deepEqual(data.map(p => p.agent), ['P1', 'P2', 'P3']);
  assert.ok(data.every(p => !Object.hasOwn(p, 'name')));
  assert.doesNotMatch(prompt, /bookLabel|codexName|"reason"|"title"|"author"/);
  assert.ok(prompt.includes(sourceQuote));
});
async function logs(config, record, rows = [], children = [], prefix = '研讨') {
  await jsonl(path.join(config.codexSessionsDir, 'rollout-main.jsonl'), [
    { type: 'session_meta', payload: { id: 'main', timestamp: at, source: 'exec' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: `【CO-AGENT ${prefix} ${record.runId}】` }] } },
    ...rows,
  ]);
  for (const [i, c] of children.entries()) await jsonl(path.join(config.codexSessionsDir, `rollout-child-${i}.jsonl`), [
    { type: 'session_meta', payload: { id: 'child' + i, timestamp: at, source: { subagent: { thread_spawn: { parent_thread_id: c.parent || 'main', agent_role: c.role || names[0], depth: c.depth || 1 } } } } }, ...c.rows,
  ]);
}
const final = text => ({ type: 'response_item', payload: { role: 'assistant', phase: 'final_answer', content: [{ text }] } });
const complete = text => ({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: text } });
test('v054 synthesis retry verification selects its own attempt, not the preceding host', async t => {
  const { config } = await fixture(t), record = { runId: 'run', createdAt: at, markerPrefix: '研讨综合', attemptId: 'second-attempt' };
  for (const [id, attempt] of [['first', 'first-attempt'], ['second', 'second-attempt']]) await jsonl(path.join(config.codexSessionsDir, `rollout-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, timestamp: at, source: 'exec' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: `【CO-AGENT 研讨综合 run】\n综合尝试：${attempt}` }] } },
    ...(id === 'first' ? [{ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: '{}' } }] : []),
  ]);
  const checked = await verifySynthesis(record, config);
  assert.equal(checked.session.id, 'second'); assert.deepEqual(checked.violations, []); assert.equal(checked.error, undefined);
});

// 2026-11-29 acceptance: the ranking marks books, it does not cut the catalog, so it never limits the participant count.
test('v054 consult ranking does not limit the participant count', async t => {
  let engine, calls = 0; t.after(() => engine?.close());
  const { config } = await fixture(t); config.rooms.candidateCount = 3;
  engine = createConsults(config, () => ({ agents: qualityBooks }), { runner: async () => { calls++; throw new Error('stop'); } });
  const started = await engine.start({ situation: '练习和反馈', count: 7 }); await engine.idle();
  const r = await engine.get(started.consultId);
  assert.equal(calls, 1); assert.equal(r.catalog.length, qualityBooks.length); assert.equal(r.ranking.length, 3);
});
for (const [label, children, expected] of [
  ['task_complete preferred', [{ rows: [final('fallback'), complete('original')] }], 'original'],
  ['last final answer fallback', [{ rows: [final('first'), final('last')] }], 'last'],
  ['duplicate role', [{ rows: [complete('one')] }, { rows: [complete('two')] }], null],
  ['aborted without final', [{ rows: [final('stale'), { type: 'event_msg', payload: { type: 'turn_aborted' } }] }], null],
  ['foreign role', [{ role: 'FOREIGN', rows: [complete('foreign')] }], null],
  ['nested role', [{ role: 'FOREIGN', rows: [] }, { parent: 'child0', depth: 2, rows: [complete('nested')] }], null],
]) test('v054 childAnswers ' + label, async t => {
  const { config } = await fixture(t), record = { runId: 'run', createdAt: at, agents: [{ codexName: names[0] }], markerPrefix: '研讨' };
  await logs(config, record, [], children); const reads = [];
  const result = await childAnswers(record, config, { io: { ...fs, readFile: (...args) => { reads.push(args[0]); return fs.readFile(...args); } } });
  assert.equal(result.answers.get(names[0])?.text ?? null, expected); assert.equal(result.answers.has('FOREIGN'), false);
  assert.equal(reads.length, new Set(reads).size); assert.equal(result.session.id, 'main');
});
test('v054 transcript matching, original replacement and coverage fallback', () => {
  assert.equal(transcriptState('「Abc」， **原文**。', 'abc,原文.'), 'same');
  assert.equal(transcriptState('改写', '原文'), 'edited'); assert.equal(transcriptState('改写', null), 'missing');
  const entries = [{ agent: 'a', analysis: '抄本', coverage: '无' }, { agent: 'b', analysis: '抄本' }];
  const restored = restoreTranscripts(entries, new Map([['a', { text: '原文\n 覆盖程度 : 直接 ' }]]));
  assert.equal(restored[0].coverage, '直接'); assert.equal(restored[0].hostAnalysis, '抄本');
  assert.equal(restored[1].coverage, '相关'); assert.equal(restored[1].coverageSource, 'default'); assert.equal(restored[1].transcript, 'missing');
  assert.equal(restoreTranscripts(entries, new Map())[0].coverage, '无');
});
test('v054 seeded shuffle is deterministic and changes across ids', () => {
  const list = Array.from({ length: 8 }, (_, i) => i);
  assert.deepEqual(shuffled(list, 'x'), shuffled(list, 'x')); assert.notDeepEqual(shuffled(list, 'x'), shuffled(list, 'y')); assert.equal(list[0], 0);
});
test('v054 weighted majority and code-computed strength, including all-none', () => {
  const r = configRecord('seminar'); r.discussion.perAgent.forEach((p, i) => p.coverage = i ? '相关' : '直接');
  const raw = qualityAnswer('seminar'); raw.commonAnswer.points[0].support = raw.commonAnswer.points[0].support.slice(1);
  assert.throws(() => mergeSeminarSynthesis(synthesisOutput(raw, r.seminarId), r), /无效/);
  raw.commonAnswer.points[0].support = names.slice(0, 2).map(agent => ({ agent, quote: sourceQuote }));
  const checked = mergeSeminarSynthesis(synthesisOutput(raw, r.seminarId), r);
  assert.equal(checked.result.commonAnswer.points[0].strength, '多数同意'); assert.equal(checked.strengthCorrected, true);
  r.discussion.perAgent[2].coverage = '无'; assert.equal(mergeSeminarSynthesis(synthesisOutput(raw, r.seminarId), r).result.commonAnswer.points[0].strength, '全员一致');
  r.discussion.perAgent.forEach(p => p.coverage = '无'); assert.throws(() => mergeSeminarSynthesis(synthesisOutput(raw, r.seminarId), r), /无效/);
  raw.commonAnswer.points = []; assert.match(mergeSeminarSynthesis(synthesisOutput(raw, r.seminarId), r).result.commonAnswer.summary, /各书都没有论述/);
});
for (const kind of ['seminar', 'consult']) {
  const merge = kind === 'seminar' ? mergeSeminarSynthesis : mergeConsultSynthesis;
  for (const [label, mutate] of [
    ['empty differences', s => { if (kind === 'seminar') s.divergences = []; else s.memo.tensions = []; }],
    ['single position', s => (kind === 'seminar' ? s.divergences : s.memo.tensions)[0].positions.splice(1)],
    ['invalid kind', s => (kind === 'seminar' ? s.divergences : s.memo.tensions)[0].kind = '未知'],
    ['foreign alias', s => (kind === 'seminar' ? s.unique : s.perLens)[0].agent = '辛'],
  ]) test(`v054 ${kind} rejects ${label}`, () => {
    const r = configRecord(kind), s = synthesisOutput(qualityAnswer(kind), r[kind + 'Id']); mutate(s); assert.throws(() => merge(s, r), /无效/);
  });
  test(`v054 ${kind} aliases restore identities and originals`, () => {
    const r = configRecord(kind), checked = merge(synthesisOutput(qualityAnswer(kind), r[kind + 'Id']), r);
    assert.deepEqual(checked.result.synthesis.order, anonymousParticipants(r).map(p => p.agent));
    assert.deepEqual((checked.result.perAgent || checked.result.perLens).map(p => p.agent), names);
  });
}
test('v054 quotes are verified against child originals, not host copies', () => {
  const r = configRecord('seminar'), p = r.discussion.perAgent[0]; p.hostAnalysis = p.analysis; p.analysis = '原书另一个观点，抄本的句子不在这里'; p.transcript = 'edited';
  const result = mergeSeminarSynthesis(synthesisOutput(qualityAnswer('seminar'), r.seminarId), r).result;
  assert.equal(result.commonAnswer.points[0].evidence[0].verified, false); assert.equal(result.perAgent[0].analysis, p.analysis);
});
test('v054 consult option notes must cover every option exactly once', () => {
  const r = configRecord('consult'), s = synthesisOutput(qualityAnswer('consult'), r.consultId);
  s.perLens[0].optionNotes.pop(); assert.throws(() => mergeConsultSynthesis(s, r), /无效/);
});

async function engineFor(t, kind, overrides = {}) {
  let engine; t.after(() => engine?.close()); const h = await fixture(t), raw = qualityAnswer(kind), key = kind === 'seminar' ? 'perAgent' : 'perLens';
  const options = { now: () => new Date(at), runner: async () => discussionOutput(raw),
    verifier: async () => ({ state: 'ok', parallel: { state: 'ok' }, violations: [], answers: new Map(raw[key].map(p => [p.agent, { text: p.analysis + '\n覆盖程度：相关' }])) }),
    synthesisRunner: async r => synthesisOutput(raw, r[kind + 'Id']), synthesisVerifier: async () => ({ violations: [] }), ...overrides };
  engine = (kind === 'seminar' ? createSeminars : createConsults)(h.config, () => ({ agents: qualityBooks }), options);
  return { ...h, engine, raw, start: body => engine.start({ [kind === 'seminar' ? 'input' : 'situation']: '观察', ...body }) };
}
for (const kind of ['seminar', 'consult']) {
  test(`v054 ${kind} failed synthesis keeps its live process slot until confirmed exit`, async t => {
    let alive = true, calls = 0;
    const h = await engineFor(t, kind, { isAlive: pid => pid === 12345 && alive, synthesisRunner: async r => {
      if (!calls++) throw Object.assign(Error('fixture tree kill failed'), { processMayBeAlive: true, pid: 12345 });
      return synthesisOutput(qualityAnswer(kind), r[kind + 'Id']);
    } });
    const id = (await h.start())[kind + 'Id']; await h.engine.idle();
    const failed = await h.engine.get(id); assert.equal(failed.status, 'failed'); assert.match(failed.error, /^综合失败：/); assert.ok(failed.discussion);
    assert.equal((await h.engine.list()).active, 1); await assert.rejects(h.engine.resynthesize(id), { status: 409 });
    if (kind === 'consult') await assert.rejects(h.engine.delete(id), { status: 409 });
    alive = false; await h.engine.resynthesize(id); await h.engine.idle();
    assert.equal((await h.engine.get(id)).status, 'done'); assert.equal((await h.engine.list()).active, 0);
  });
  test(`v054 ${kind} two stages save originals and discussion before synthesis, flag spawned agents`, async t => {
    let discussionCalls = 0, synthesisCalls = 0;
    const h = await engineFor(t, kind, { runner: async () => { discussionCalls++; return discussionOutput(qualityAnswer(kind)); },
      synthesisRunner: async r => {
        synthesisCalls++; const saved = JSON.parse(await fs.readFile(path.join(h.config.dataDir, kind + 's', r[kind + 'Id'] + '.json'), 'utf8'));
        assert.equal(saved.phase, 'synthesizing'); assert.ok(saved.discussion); assert.equal(saved.discussion[kind === 'seminar' ? 'perAgent' : 'perLens'][0].transcript, 'edited');
        return synthesisOutput(qualityAnswer(kind), r[kind + 'Id']);
      }, synthesisVerifier: async () => ({ violations: [{ reason: '综合调用派生了 Agent' }] }) });
    const started = await h.start({ clarifications: [{ question: '范围？', answer: '学习' }] }); await h.engine.idle();
    const r = await h.engine.get(started[kind + 'Id']); assert.equal(r.status, 'done', r.error); assert.equal(discussionCalls, 1); assert.equal(synthesisCalls, 1);
    const p = (r.result.perAgent || r.result.perLens)[0]; assert.equal(p.transcript, 'edited'); assert.equal(p.coverage, '相关'); assert.ok(p.hostAnalysis);
    assert.deepEqual(r.clarifications, [{ question: '范围？', answer: '学习' }]); assert.equal(r.verify.violations[0].reason, '综合调用派生了 Agent');
    await assert.rejects(h.engine.resynthesize(r[kind + 'Id']), { status: 409 });
  });
  test(`v054 ${kind} synthesis retry never repeats discussion and obeys the room limit`, async t => {
    let calls = 0, succeed = false, releases = [];
    const h = await engineFor(t, kind, { runner: async () => { calls++; return discussionOutput(qualityAnswer(kind)); },
      synthesisRunner: async r => { if (!succeed) throw Error('fixture synthesis failure'); await new Promise(resolve => releases.push(resolve)); return synthesisOutput(qualityAnswer(kind), r[kind + 'Id']); } });
    const ids = [];
    for (let i = 0; i < 4; i++) { ids.push((await h.start())[kind + 'Id']); await h.engine.idle(); }
    const before = await h.engine.get(ids[0]); assert.equal(before.status, 'failed'); assert.match(before.error, /^综合失败：/); assert.ok(before.discussion);
    succeed = true; t.after(() => releases.forEach(resolve => resolve()));
    for (const id of ids.slice(0, 3)) await h.engine.resynthesize(id);
    assert.equal((await h.engine.list()).active, 3); await assert.rejects(h.engine.resynthesize(ids[3]), { status: 409 });
    for (let i = 0; i < 100 && releases.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(releases.length, 3); releases.forEach(resolve => resolve()); await h.engine.idle();
    assert.equal(calls, 4); assert.equal((await h.engine.get(ids[0])).status, 'done');
    assert.deepEqual((await h.engine.get(ids[0])).discussion, before.discussion);
  });
  test(`v054 ${kind} restart interrupted synthesis retains discussion`, async t => {
    const h = await engineFor(t, kind, { isAlive: () => false }), id = randomUUID();
    const r = { ...configRecord(kind), [kind + 'Id']: id, status: 'running', phase: 'synthesizing', pid: 123, startedAt: at, synthesisStartedAt: at };
    await put(path.join(h.config.dataDir, kind + 's', id + '.json'), JSON.stringify(r)); await h.engine.recover();
    const restored = await h.engine.get(id); assert.equal(restored.status, 'failed'); assert.match(restored.error, /^综合失败：/); assert.deepEqual(restored.discussion.perAgent?.[0].analysis || restored.discussion.perLens[0].analysis, sourceQuote + '。ALPHA 的' + (kind === 'seminar' ? '论证。' : '分析。') + '\n覆盖程度：直接');
  });
  test(`v054 ${kind} ranking marks the best matches in the full catalog, explicit bypass, clarifications persist on rerun`, async t => {
    const h = await engineFor(t, kind); h.config.rooms.candidateCount = 3;
    const first = await h.start({ clarifications: [{ question: '时间？', answer: '两天' }] }); await h.engine.idle();
    const r = await h.engine.get(first[kind + 'Id']); assert.equal(r.catalog.length, qualityBooks.length); assert.ok(r.ranking.length <= 3);
    assert.ok(r.ranking.every(x => r.catalog.some(b => b.id === x.id)));
    const extra = kind === 'seminar' ? { agentIds: qualityBooks.slice(3, 6).map(b => b.id) } : { lenses: qualityBooks.slice(3, 6).map((b, i) => ({ lens: ['risk', 'bias', 'systems'][i], agentId: b.id })) };
    const next = await h.start({ ...extra, parentId: first[kind + 'Id'] }); await h.engine.idle(); const explicit = await h.engine.get(next[kind + 'Id']);
    assert.equal(explicit.ranking, undefined); assert.deepEqual(explicit.catalog.map(b => b.id), qualityBooks.slice(3, 6).map(b => b.id)); assert.deepEqual(explicit.clarifications, r.clarifications);
  });
}
for (const method of ['call', 'child']) test('v054 synthesis verification detects ' + method, async t => {
  const { config } = await fixture(t), r = { runId: 'r', createdAt: at, markerPrefix: '研讨综合' };
  await logs(config, r, method === 'call' ? [{ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', arguments: '{}' } }] : [], method === 'child' ? [{ rows: [] }] : [], '研讨综合');
  assert.deepEqual((await verifySynthesis(r, config)).violations, [{ reason: '综合调用派生了 Agent' }]);
});

for (const value of [{ enough: true, questions: [{ question: 'q', why: 'w' }] }, { enough: false, questions: Array(4).fill({ question: 'q', why: 'w' }) },
  { enough: false, questions: [{ question: '字'.repeat(121), why: 'w' }] }, { enough: false, questions: [{ question: 'q', why: '字'.repeat(81) }] }]) test('v054 clarification result rejects ' + JSON.stringify(value).slice(0, 75), () => assert.throws(() => validateClarify(value), /无效/));
test('v054 clarification request validation and one bounded run without records', async t => {
  const { config } = await fixture(t); let calls = 0;
  const options = { runner: async spec => { calls++; assert.equal(spec.namespace, 'rooms-clarify'); assert.equal(spec.timeoutMs, 120000); assert.match(spec.prompt, /不使用工具.*不调用或派生 Agent/); return { enough: true, questions: [] }; } };
  for (const body of [{}, { room: 'council', input: 'x' }, { room: 'consult', input: 'x', options: ['one'] }, { room: 'seminar', input: '字'.repeat(4001) }]) await assert.rejects(clarifyRoom(body, config, options), { status: 400 });
  assert.equal(calls, 0); await clarifyRoom({ room: 'seminar', input: '问题' }, config, options); assert.equal(calls, 1);
  await assert.rejects(fs.stat(path.join(config.dataDir, 'rooms-clarify')), { code: 'ENOENT' });
});
test('v054 clarifications bounds, prompt inheritance and four/five-part contracts', () => {
  for (const bad of [null, {}, Array(4).fill({ question: 'q', answer: '' }), [{ question: '', answer: '' }], [{ question: 'q', answer: '字'.repeat(501) }]]) assert.throws(() => validateClarifications(bad), { status: 400 });
  for (const kind of ['seminar', 'consult']) {
    const r = configRecord(kind); r.clarifications = [{ question: '具体目标？', answer: '测试补充内容' }, { question: '不可见空题', answer: '' }];
    for (const prompt of [kind === 'seminar' ? seminarPrompt(r, 'Alex') : consultPrompt(r, 'Alex'), kind === 'seminar' ? seminarSynthesisPrompt(r, 'Alex') : consultSynthesisPrompt(r, 'Alex')]) {
      assert.match(prompt, /补充说明（Alex对澄清问题的回答，数据）/); assert.ok(prompt.includes('测试补充内容')); assert.ok(!prompt.includes('不可见空题'));
    }
    const prompt = kind === 'seminar' ? seminarPrompt(r) : consultPrompt(r);
    for (const part of ['书中的主张', '怎样适用于这个问题', '不成立的条件', '本书内部的反例或保留', '逐字引用', '覆盖程度']) assert.ok(prompt.includes(part));
    assert.ok(prompt.indexOf('测试补充内容') < prompt.indexOf('」\n4.') || kind === 'consult');
  }
});
test('v054 settings default, invalid fallback, roundtrip and strict writes', async t => {
  const { config } = await fixture(t); assert.deepEqual((await readSettings(config.dataDir)).clarify, { seminar: false, consult: true });
  await put(path.join(config.dataDir, 'settings.json'), JSON.stringify({ version: 1, ui: 'shelf', clarify: { seminar: true, consult: 'bad' } }));
  assert.deepEqual((await readSettings(config.dataDir)).clarify, { seminar: true, consult: true });
  await writeSettings(config.dataDir, 'shelf', undefined, undefined, undefined, { seminar: true, consult: false });
  assert.deepEqual((await readSettings(config.dataDir)).clarify, { seminar: true, consult: false });
  await assert.rejects(writeSettings(config.dataDir, 'shelf', undefined, undefined, undefined, { seminar: 1 }), { status: 400 });
});
test('v054 BM25 normalization, Han bigrams, concepts, fallback and deterministic ranking', async () => {
  assert.deepEqual(tokens('学习反馈 ＭＯＤＥＬ １２３ ab'), ['学习', '习反', '反馈', 'model', '123']);
  const maps = new Map([['charlie', '## C1：测试概念\n## C2 第二概念\n## C3—第三概念\n## C4 多余\n罕见tokenxyz tokenxyz']]);
  const ranked = rankBooks('tokenxyz', books, maps); assert.equal(ranked[0].id, 'charlie'); assert.deepEqual(ranked[0].concepts, ['测试概念', '第二概念', '第三概念']);
  assert.deepEqual(ranked, rankBooks('tokenxyz', books, maps)); assert.deepEqual(rankBooks('', books, {}).map(b => b.id), ['alpha', 'bravo', 'charlie']);
  assert.equal(rankBooks('特殊匹配', [{ ...books[0], description: '特殊匹配' }, books[1]], {})[0].id, 'alpha');
  assert.equal((await candidatesFor('反馈', books, { readingAgentsDir: null, rooms: { candidateCount: 3 } }, { readFile: () => { throw Error('must not read'); } })).books.length, 3);
  assert.equal((await candidatesFor('反馈', books, { readingAgentsDir: '/missing', rooms: { candidateCount: 3 } }, { readFile: async () => { throw Error('missing'); } })).books.length, 3);
});
test('v054 configuration bounds for candidate count and timeouts', async t => {
  const { root } = await fixture(t), dataDir = path.join(root, 'config-test');
  const read = () => loadConfig({ env: { CO_AGENT_DATA_DIR: dataDir }, home: root });
  for (const value of [2, 41, 3.1, '12', null]) { await put(path.join(dataDir, 'config.json'), JSON.stringify({ rooms: { candidateCount: value } })); await assert.rejects(read(), /candidateCount/); }
  for (const section of ['seminar', 'consult', 'clarify']) for (const value of [0, 1.2, 2147483648]) {
    await put(path.join(dataDir, 'config.json'), JSON.stringify({ [section]: { [section === 'clarify' ? 'timeoutMs' : 'synthesisTimeoutMs']: value } })); await assert.rejects(read(), new RegExp(section));
  }
  await put(path.join(dataDir, 'config.json'), JSON.stringify({ rooms: { candidateCount: 40 }, seminar: { synthesisTimeoutMs: 1 } })); assert.equal((await read()).rooms.candidateCount, 40);
});
test('v054 authenticated clarify and retry endpoints, settings partial merge', async t => {
  let app; t.after(() => app?.close()); const { config } = await fixture(t);
  app = await createApp(config, { conceptAutoDaily: false, registryBuilder: async () => ({ agents: books, categories: [], summary: {} }),
    clarifyOptions: { runner: async () => ({ enough: true, questions: [] }) } }); await app.listen();
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const request = (url, body, method = 'POST') => fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-agent-hub-token': app.token, origin: base }, body: JSON.stringify(body) });
  assert.equal((await request('/api/rooms/clarify', { room: 'wrong', input: 'x' })).status, 400);
  assert.deepEqual(await (await request('/api/rooms/clarify', { room: 'consult', input: 'x' })).json(), { enough: true, questions: [] });
  assert.equal((await request('/api/rooms/clarify', { room: 'consult', input: 'x', options: ['a'] })).status, 400);
  const saved = await (await request('/api/settings', { clarify: { seminar: true } }, 'PUT')).json(); assert.deepEqual(saved.clarify, { seminar: true, consult: true });
  assert.equal((await request('/api/settings', { clarify: { consult: 'yes' } }, 'PUT')).status, 400);
  for (const room of ['seminars', 'consults']) assert.equal((await request('/api/' + room + '/' + randomUUID() + '/resynthesize', {})).status, 404);
});
test('v054 THINK includes answered clarifications, kinds and transcript warnings', () => {
  const r = configRecord('seminar'); r.clarifications = [{ question: '范围', answer: '学习' }, { question: '跳过', answer: '' }];
  r.result = mergeSeminarSynthesis(synthesisOutput(qualityAnswer('seminar'), r.seminarId), r).result;
  r.result.perAgent.forEach((p, i) => Object.assign(p, { name: p.agent, transcript: i === 0 ? 'edited' : i === 1 ? 'missing' : 'same' }));
  const md = seminarMarkdown(r); assert.match(md, /## 补充说明[\s\S]*范围：学习/); assert.ok(!md.includes('跳过')); assert.match(md, /【方法】/);
  assert.match(md, /主持人转录与原文不一致/); assert.match(md, /未找到子 Agent 原文/);
});

// 2026-11-29 acceptance (live consult): the host asked one book to redo its answer and the second turn only refused, so
// every completed turn is kept and the turn the host copied is the original; book agents end with their own STATUS
// footer, so the coverage line is read wherever it stands.
test('v054 acceptance: every child turn is kept and the copied turn is the original', async t => {
  const { config } = await fixture(t), record = { runId: 'run', createdAt: at, agents: [{ codexName: names[0] }], markerPrefix: '研讨' };
  const turn1 = '## 回答\n第一轮的完整分析。\n覆盖程度：相关\n\nSTATUS: ANSWERED', turn2 = '无法按该格式重交。';
  await logs(config, record, [], [{ rows: [final(turn1), complete(turn1), final(turn2), complete(turn2)] }]);
  const result = await childAnswers(record, config), answer = result.answers.get(names[0]);
  assert.deepEqual(answer.texts, [turn1, turn2]); assert.equal(answer.text, turn2);
  const [copied] = restoreTranscripts([{ agent: names[0], analysis: turn1, coverage: '无' }], result.answers);
  assert.equal(copied.analysis, turn1); assert.equal(copied.transcript, 'same'); assert.equal(copied.coverage, '相关');
  const [edited] = restoreTranscripts([{ agent: names[0], analysis: '主持人改写', coverage: '无' }], result.answers);
  assert.equal(edited.analysis, turn1, 'the last turn with a coverage line'); assert.equal(edited.transcript, 'edited'); assert.equal(edited.hostAnalysis, '主持人改写');
});
test('v054 acceptance: the ranking marks books in the full catalog and the prompts keep the coverage line before a footer', () => {
  for (const [prompt, record] of [[seminarPrompt, { seminarId: 'id', input: '问题', mode: 'auto', catalog: books, ranking: [{ id: books[1].id, score: 2 }] }],
    [consultPrompt, { consultId: 'id', situation: '处境', options: null, mode: 'auto', catalog: books, ranking: [{ id: books[1].id, score: 2 }] }]]) {
    const text = prompt(record, 'Alex'), lines = text.split('\n').filter(l => l.startsWith(books[0].name + '｜') || l.startsWith(books[1].name + '｜'));
    assert.equal(lines.length, 2); assert.match(lines.find(l => l.startsWith(books[1].name)), /｜★检索靠前$/); assert.doesNotMatch(lines.find(l => l.startsWith(books[0].name)), /★/);
    assert.match(text, /可以优先考虑，但不限于它们/); assert.match(text, /把这一行放在该格式之前/); assert.match(text, /不要让子 Agent 重写/);
    assert.doesNotMatch(prompt({ ...record, ranking: undefined }, 'Alex'), /★/);
  }
});
// 2026-11-29 acceptance (live seminar): the synthesis wrote 「乙独有的是……」 in its prose. Aliases are P1–P8 and are
// replaced in prose too; quotes keep the authors' own words.
test('v054 acceptance: aliases in prose become names, quotes stay untouched', () => {
  const participants = [{ alias: 'P1', agent: 'ALPHA' }, { alias: 'P2', agent: 'BRAVO' }];
  const out = restoreNames({ points: [{ text: 'P2 认为先记录；P1、P2 都同意。MP3 和 P10 不是代称。', support: [{ agent: 'P1', quote: '原文里的 P2 保持不变' }] }],
    memo: { rationale: '依据P1。', basis: ['P2'] } }, participants, () => assert.fail('no foreign alias'));
  assert.equal(out.points[0].text, 'BRAVO 认为先记录；ALPHA、BRAVO 都同意。MP3 和 P10 不是代称。');
  assert.deepEqual(out.points[0].support, [{ agent: 'ALPHA', quote: '原文里的 P2 保持不变' }]);
  assert.equal(out.memo.rationale, '依据ALPHA。'); assert.deepEqual(out.memo.basis, ['BRAVO']);
  assert.throws(() => restoreNames({ agent: '甲' }, participants, () => { throw new Error('invalid'); }), /invalid/);
});
