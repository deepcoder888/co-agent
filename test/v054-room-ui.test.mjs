import test from 'node:test';
import assert from 'node:assert/strict';
import { appDocument } from './fixtures/app.mjs';
import { qualityBooks, qualityAnswer, discussionOutput, synthesisOutput } from './fixtures/room-quality.mjs';
import { mountApp } from '../public/app.js';
import { roomClarifier } from '../public/room-clarify.js';
import { createConsults } from '../public/consults.js';
import { mergeSeminarSynthesis } from '../src/seminars/runner.mjs';
import { mergeConsultSynthesis } from '../src/consults/runner.mjs';

const questions = [{ question: '希望观察多久？', why: '时长改变安排' }, { question: '已经试过什么？', why: '避免重复' }];
const registry = { agents: qualityBooks.map(a => ({ ...a, platforms: { ...a.platforms, claude: { available: false } }, permissions: {}, sync: { state: '同步' } })), categories: ['学习'], summary: { books: 7, roles: 0 }, sources: [], outOfScope: [], conflicts: [], missingFromDisk: [] };
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };
async function screen(t) {
  const { doc } = await appDocument('shelf'), requests = [], records = { seminars: new Map(), consults: new Map() };
  doc.createTextNode = text => { const node = doc.createElement('text'); node.textContent = text; return node; };
  const settings = { ui: 'shelf', clarify: { seminar: false, consult: true } };
  const state = { reply: { enough: false, questions }, error: null };
  const app = await mountApp(doc, async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    requests.push({ url, body, method: opts.method }); let value = { items: [], unavailable: [] };
    if (url === '/api/registry') value = registry;
    else if (url === '/api/stats') value = { perAgent: {}, sources: [], limitedReasons: [] };
    else if (url === '/api/settings') { if (body?.clarify) Object.assign(settings.clarify, body.clarify); value = settings; }
    else if (url === '/api/rooms/clarify') {
      if (state.error) return { ok: false, status: 500, json: async () => ({ error: state.error }) };
      value = await state.reply;
    } else {
      const match = url.match(/^\/api\/(seminars|consults)(.*)$/);
      if (match) {
        const [, room, tail] = match, idKey = room === 'seminars' ? 'seminarId' : 'consultId', list = records[room];
        if (tail.startsWith('?')) value = { items: [...list.values()], active: 0, parallel: 3, running: null };
        else if (!tail && body) {
          const id = 'created-' + list.size;
          value = { [idKey]: id }; list.set(id, { ...body, ...value, status: 'queued', phase: null, createdAt: new Date().toISOString(), result: null });
        } else if (tail.endsWith('/resynthesize')) value = { [idKey]: tail.split('/')[1] };
        else value = list.get(tail.slice(1));
      }
    }
    return { ok: true, json: async () => structuredClone(value) };
  }, { confirm: async () => true });
  t.after(() => app.dispose());
  return { doc, app, requests, records, settings, state };
}
async function opening(h, room) {
  await h.app.actions.openRoom(room); await h.app.actions.newRoomRecord(room);
  const input = h.doc.getElementById(room === 'seminars' ? 'room-seminars-question' : 'room-consults-situation');
  // The input ID is part of the shared room's public form contract.
  assert.ok(input); input.value = '如何安排观察任务？'; await input.fire('input');
}
for (const room of ['seminars', 'consults']) for (const skip of [false, true]) test(`v054 UI ${room} clarifies then ${skip ? 'skips' : 'answers'}`, async t => {
  const h = await screen(t); await opening(h, room);
  const check = h.doc.getElementById(`room-${room}-clarify`);
  assert.equal(check.checked, room === 'consults');
  if (!check.checked) { check.checked = true; await check.fire('change'); }
  const wait = deferred(); h.state.reply = wait.promise;
  const pending = h.doc.getElementById(`room-${room}-start`).fire('click');
  await new Promise(resolve => setImmediate(resolve)); assert.match(h.doc.body.textContent, /正在检查问题/);
  wait.resolve({ enough: false, questions }); await pending;
  assert.equal(h.requests.filter(r => r.url === '/api/' + room && r.body).length, 0);
  const answer = h.doc.getElementById(`room-${room}-clarification-0`);
  assert.ok(answer); answer.value = '观察两周'; await answer.fire('input');
  await h.doc.getElementById(`room-${room}-clarify-${skip ? 'skip' : 'start'}`).fire('click');
  const post = h.requests.find(r => r.url === '/api/' + room && r.body);
  assert.deepEqual(post.body.clarifications, questions.map((q, i) => ({ question: q.question, answer: !skip && i === 0 ? '观察两周' : '' })));
  if (room === 'seminars') assert.ok(h.requests.some(r => r.url === '/api/settings' && r.method === 'PUT' && r.body?.clarify.seminar));
});

test('v054 UI clarification failure permits direct start; enough starts immediately', async t => {
  const h = await screen(t); await opening(h, 'consults'); h.state.error = '检查暂不可用';
  await h.doc.getElementById('room-consults-start').fire('click');
  assert.match(h.doc.body.textContent, /检查暂不可用/);
  await h.doc.getElementById('room-consults-clarify-direct').fire('click');
  assert.equal(h.requests.filter(r => r.url === '/api/consults' && r.body).length, 1);
  h.state.error = null; h.state.reply = { enough: true, questions: [] };
  await opening(h, 'consults'); await h.doc.getElementById('room-consults-start').fire('click');
  assert.equal(h.requests.filter(r => r.url === '/api/consults' && r.body).length, 2);
});

for (const room of ['seminars', 'consults']) test('v054 UI ' + room + ' original markers, kind, ranking, explanations, phases and retry', async t => {
  const h = await screen(t), kind = room === 'seminars' ? 'seminar' : 'consult', raw = qualityAnswer(kind);
  const record = { [kind + 'Id']: 'saved', status: 'done', mode: 'auto', input: '问题', situation: '处境', createdAt: new Date().toISOString(),
    clarifications: [{ question: '时长', answer: '两周' }, { question: '跳过项', answer: '' }], ranking: [{ id: 'alpha', score: 1 }],
    catalog: qualityBooks, discussion: discussionOutput(raw) };
  const entries = record.discussion.perAgent || record.discussion.perLens;
  entries.forEach((p, i) => { p.coverage = '直接'; p.transcript = ['edited', 'missing', 'same'][i]; });
  record.result = (kind === 'seminar' ? mergeSeminarSynthesis : mergeConsultSynthesis)(synthesisOutput(raw, 'saved'), record).result;
  h.records[room].set('saved', record); await h.app.actions.openRoom(room);
  const main = h.doc.querySelector(`.room-main[data-room="${room}"]`);
  for (const text of ['主持人转录与原文不一致', '未找到子 Agent 原文', '补充说明', '两周', '匹配度最高的 1 本书已在目录中标出', kind === 'seminar' ? '方法' : '适用条件']) assert.ok(main.textContent.includes(text), text);
  assert.ok(!main.textContent.includes('跳过项'));
  for (const phase of ['discussing', 'synthesizing']) {
    Object.assign(record, { status: 'running', phase, result: null }); await h.app.actions[kind === 'seminar' ? 'selectSeminar' : 'selectConsult']('saved');
    assert.match(main.textContent, phase === 'discussing' ? /讨论中/ : /综合中/);
  }
  Object.assign(record, { status: 'failed', error: '综合失败：测试', result: null }); await h.app.actions[kind === 'seminar' ? 'selectSeminar' : 'selectConsult']('saved');
  assert.ok(main.textContent.includes('先记录观察')); assert.ok(main.textContent.includes('主持人转录与原文不一致'));
  await h.doc.getElementById(`room-${room}-resynthesize`).fire('click');
  assert.equal(h.requests.filter(r => r.url === `/api/${room}/saved/resynthesize`).length, 1);
  assert.equal(h.requests.filter(r => r.url === '/api/rooms/clarify').length, 0);
});

test('v054 stale clarification and settings replies cannot replace an edited draft or preference', async () => {
  const wait = deferred(), settings = deferred(), calls = [];
  const c = roomClarifier('consult', async (url, body) => { calls.push({ url, body }); return url.includes('clarify') ? wait.promise : body ? {} : settings.promise; }, () => {});
  const load = c.load(); await c.setEnabled(false); settings.resolve({ clarify: { consult: true } }); await load; assert.equal(c.state.enabled, false);
  await c.setEnabled(true); const check = c.check('旧问题'); c.reset(); wait.resolve({ enough: false, questions });
  assert.equal(await check, false); assert.deepEqual(c.state.questions, []); assert.equal(c.state.loading, false);
  assert.deepEqual(calls.filter(c => c.body?.clarify).map(c => c.body.clarify.consult), [false, true]);
});

test('v054 disabled clarification still permits only one consultation submit at a time', async t => {
  const gate = deferred(); let posts = 0;
  const c = createConsults({ getRegistry: () => registry, setTimer: () => 1, clearTimer: () => {}, api: async (url, body) => {
    if (url === '/api/settings') return { clarify: { consult: false } };
    if (url === '/api/consults' && body) { posts++; return gate.promise; }
    return { items: [], running: null };
  } }); t.after(() => c.dispose());
  await c.refresh(); c.setConsultDraft({ situation: '处境' });
  const first = c.startConsult(); assert.equal(await c.startConsult(), false); assert.equal(posts, 1);
  gate.resolve({ consultId: 'new' }); assert.equal(await first, true);
});
