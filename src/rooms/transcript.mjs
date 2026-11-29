const quoteForms = { '，': ',', '、': ',', '。': '.', '；': ';', '：': ':', '！': '!', '？': '?', '（': '(', '）': ')', '…': '...' };
export const normalizeQuote = text => String(text).replace(/\s+/gu, '').replace(/[「」『』“”‘’"'—–\-*_`#>]/gu, '')
  .replace(/[，、。；：！？（）…]/gu, c => quoteForms[c]).toLowerCase();

export function transcriptState(hostText, childText) {
  return childText === null ? 'missing' : normalizeQuote(hostText) === normalizeQuote(childText) ? 'same' : 'edited';
}

// The coverage line, wherever it stands: book agents end with their own STATUS footer (live run, 2026-11-29).
export const coverageOf = text => [...String(text ?? '').matchAll(/^\s*覆盖程度\s*[:：]\s*(直接|相关|无)\s*$/gmu)].at(-1)?.[1] ?? null;
// A child may answer in several turns: the one the host copied, else the last one with a coverage line, else the last.
function originalText(entry, answer) {
  const texts = answer ? (answer.texts?.length ? answer.texts : [answer.text]).filter(t => typeof t === 'string') : [];
  return texts.find(t => transcriptState(entry.analysis, t) === 'same') ?? texts.findLast(t => coverageOf(t)) ?? texts.at(-1) ?? null;
}
export function restoreTranscripts(entries, answers, { coverage = true } = {}) {
  return entries.map(entry => {
    const text = originalText(entry, answers?.get(entry.agent)), transcript = transcriptState(entry.analysis, text);
    const result = { ...entry, analysis: text ?? entry.analysis, transcript };
    if (transcript === 'edited') result.hostAnalysis = entry.analysis;
    if (coverage) {
      const found = coverageOf(text);
      result.coverage = found ?? (['直接', '相关', '无'].includes(entry.coverage) ? entry.coverage : '相关');
      if (!found && !['直接', '相关', '无'].includes(entry.coverage)) result.coverageSource = 'default';
    }
    return result;
  });
}

export const coverageWeight = coverage => ({ 直接: 2, 相关: 1, 无: 0 })[coverage] ?? 1;
export const differenceKinds = ['结论', '适用条件', '侧重', '方法'];

// Stable across machines and independent of mutable random state.
export function shuffled(items, seed) {
  let state = 2166136261;
  for (const c of String(seed)) state = Math.imul(state ^ c.codePointAt(0), 16777619) >>> 0;
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const j = ((t ^ (t >>> 14)) >>> 0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function anonymousParticipants(record) {
  return shuffled(record.discussion.perAgent || record.discussion.perLens, record.seminarId || record.consultId)
    .map((entry, i) => ({ ...entry, alias: `P${i + 1}`, weight: coverageWeight(entry.coverage) }));
}

// Aliases are P1–P8 (2026-11-29 acceptance: with 甲乙丙 the synthesis wrote 「乙独有的是……」 in its prose, which a reader
// cannot resolve, and a bare 甲 or 乙 cannot be replaced safely in Chinese). Reference fields must be exact aliases; in
// prose every P1–P8 becomes the author's name. Quotes are the authors' own words and stay untouched.
export function restoreNames(value, participants, invalid) {
  const name = alias => participants.find(p => p.alias === alias)?.agent ?? invalid();
  const prose = text => text.replace(/(?<![A-Za-z0-9])P([1-8])(?![0-9])/g, alias => participants.find(p => p.alias === alias)?.agent ?? alias);
  const walk = (item, key) => {
    if (typeof item === 'string') return key === 'quote' ? item : prose(item);
    if (Array.isArray(item)) return item.map(x => walk(x, key));
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).map(([k, v]) => [k,
      k === 'agent' ? name(v) : k === 'basis' && Array.isArray(v) ? v.map(x => typeof x === 'string' ? name(x) : walk(x, k)) : walk(v, k)]));
  };
  return walk(value);
}
