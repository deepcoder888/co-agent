import { shuffled } from '../../src/rooms/transcript.mjs';

export const qualityBooks = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'].map(id => ({
  id, name: id.toUpperCase(), kind: 'book', primary: '学习', description: '练习和反馈', tags: [],
  book: { title: '示例读本' + id, author: '示例作者' + id },
  platforms: { codex: { available: true, name: id.toUpperCase() } }, sources: { checked: true, missing: [] },
}));
export const sourceQuote = '第三章强调先记录观察再调整方法';
export function qualityAnswer(kind, books = qualityBooks.slice(0, 3)) {
  const names = books.map(b => b.name), cite = agent => ({ agent, quote: sourceQuote });
  if (kind === 'seminar') return {
    selected: names.map(agent => ({ agent, reason: '直接相关，方法有差异' })),
    perAgent: names.map(agent => ({ agent, analysis: `${sourceQuote}。${agent} 的论证。\n覆盖程度：直接`, coverage: '直接' })),
    commonAnswer: { summary: '先观察', points: [{ text: '记录', strength: '全员一致', support: names.map(cite) }] },
    divergences: [{ topic: '方法不同', kind: '方法', positions: names.slice(0, 2).map(agent => ({ agent, view: '条件不同', quote: sourceQuote })) }],
    actions: [1, 2, 3].map(i => ({ text: '行动' + i, basis: [cite(names[0])] })),
    unique: names.map(agent => ({ agent, insight: '本书的独有条件', quote: sourceQuote })), terms: [{ zh: '观察', en: 'Observation', fr: 'Observation' }],
  };
  const lenses = names.map((agent, i) => ({ lens: ['risk', 'bias', 'systems', 'execution', 'money', 'health', 'people'][i], agent, reason: '相关' }));
  return { situation: { summary: '时段选择', decision: '选时段' }, options: [{ id: 'A', text: '调整' }, { id: 'B', text: '维持现状' }], lenses,
    perLens: lenses.map(l => ({ lens: l.lens, agent: l.agent, analysis: `${sourceQuote}。${l.agent} 的分析。\n覆盖程度：直接`,
      optionNotes: ['A', 'B'].map(option => ({ option, assessment: '中性', note: '先观察' })) })),
    memo: { recommendation: { option: null, confidence: '低', rationale: '信息不足', basis: names }, risks: [{ text: '风险', basis: [names[0]] }],
      tensions: [{ topic: '条件不同', kind: '适用条件', positions: names.slice(0, 2).map(agent => ({ agent, view: '需要观察' })) }],
      nextSteps: [1, 2, 3].map(i => ({ text: '行动' + i, basis: [names[0]] })), missingInfo: ['时段限制'] } };
}

// Old scenarios retain their complete sample answers; process doubles expose each new protocol separately.
export function discussionOutput(value) {
  if (value?.selected) return { selected: value.selected, perAgent: value.perAgent };
  if (value?.lenses) return { situation: value.situation, options: value.options, lenses: value.lenses,
    perLens: value.perLens.map(({ lens, agent, analysis }) => ({ lens, agent, analysis })) };
  return value;
}
export function synthesisOutput(value, id) {
  const entries = value.perAgent || value.perLens;
  const aliases = new Map(shuffled(entries, id).map((p, i) => [p.agent, `P${i + 1}`]));
  function walk(v) {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([key, x]) => [key, key === 'agent' ? aliases.get(x) || x : key === 'basis' ? x.map(n => typeof n === 'string' ? aliases.get(n) || n : walk(n)) : walk(x)]));
  }
  return walk(value.selected ? Object.fromEntries(['commonAnswer', 'divergences', 'actions', 'unique', 'terms'].map(k => [k, value[k]])) :
    { perLens: value.perLens.map(({ agent, optionNotes }) => ({ agent, optionNotes })), memo: value.memo });
}
export function twoPhase(options) {
  const values = new WeakMap();
  if (!options.runner) return options;
  return { ...options, runner: async (record, ...args) => {
    const value = await options.runner(record, ...args); values.set(record, value); return discussionOutput(value);
  }, synthesisRunner: async record => synthesisOutput(values.get(record), record.seminarId || record.consultId),
  synthesisVerifier: async () => ({ violations: [] }) };
}
export function processOutput(value, prompt) {
  const id = prompt.match(/【CO-AGENT (?:研讨|会诊)综合 ([^】]+)】/)?.[1];
  return id ? synthesisOutput(value, id) : discussionOutput(value);
}
