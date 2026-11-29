import { saveThink } from '../concepts/think.mjs';
import { localTime } from '../concepts/index.mjs';

export function seminarMarkdown(record) {
  const r = record.result;
  const name = agent => r.perAgent.find(a => a.agent === agent)?.name || agent;
  const book = a => a.bookLabel?.startsWith('《') ? a.bookLabel : `《${a.bookLabel || '书名未载明'}》`;
  // v0.53.12 原文回查: records saved before it have no evidence or sourceCheck and keep their old output.
  const unfound = verified => verified === false ? '（未在原文中找到）' : '';
  const quotes = (evidence, indent) => (evidence || []).map(e => `\n${indent}- ${name(e.agent)}：「${e.quote}」${unfound(e.verified)}`).join('');
  const check = r.sourceCheck ? `原文回查：${r.sourceCheck.total} 处依据，${r.sourceCheck.unverified} 处未在作者原文中找到。\n\n` : '';
  const additions = (record.clarifications || []).filter(c => c.answer.trim());
  const clarification = additions.length ? '## 补充说明\n\n' + additions.map(c => `- ${c.question}：${c.answer}`).join('\n') + '\n\n' : '';
  const transcript = state => state === 'edited' ? '主持人转录与原文不一致，下面显示的是原文\n\n' : state === 'missing' ? '未找到子 Agent 原文，下面是主持人转录\n\n' : '';
  return `# 研讨：${record.input}\n\n核心概念：${r.terms.map(t => `${t.zh} · ${t.en} · ${t.fr}`).join('；')}\n\n` +
    `${clarification}日期：${localTime(new Date(record.createdAt)).day}（本机时区）\n\n参加者：\n` +
    r.selected.map(s => { const a = r.perAgent.find(a => a.agent === s.agent); return `- ${a.name} · ${book(a)} · ${s.reason}`; }).join('\n') +
    // v0.53.13 各书独有 comes before the common answer; records without it keep their old output.
    (r.unique ? '\n\n## 各书独有\n\n' + r.unique.map(u => `- ${name(u.agent)}：${u.insight}——「${u.quote}」${unfound(u.verified)}`).join('\n') : '') +
    `\n\n## 共同答案\n\n${check}${r.commonAnswer.summary}\n\n` +
    r.commonAnswer.points.map(p => `- 【${p.strength}】${p.text}（支持：${p.support.map(name).join('、')}）${quotes(p.evidence, '  ')}`).join('\n') +
    '\n\n## 分歧点\n\n' + (r.divergences.map(d => `### ${d.kind ? `【${d.kind}】` : ''}${d.topic}\n\n${d.positions.map(p => `- ${name(p.agent)}：${p.view}${p.quote ? `——「${p.quote}」${unfound(p.verified)}` : ''}`).join('\n')}`).join('\n\n') || '无已列明分歧。') +
    // Three spaces nest the quotes under a numbered item in Markdown ("1. " is three characters wide).
    '\n\n## 行动建议\n\n' + r.actions.map((a, i) => `${i + 1}. ${a.text}（依据：${a.basis.map(name).join('、')}）${quotes(a.evidence, '   ')}`).join('\n') +
    '\n\n## 各作者的看法\n\n' + r.perAgent.map(a => `### ${a.name} · ${book(a)}\n\n${transcript(a.transcript)}${a.analysis}`).join('\n\n') + '\n';
}
export function saveSeminarThink(record, dir, options = {}) {
  return saveThink(Array.from(record.input).slice(0, 40).join(''), seminarMarkdown(record), dir, { ...options, extension: '.md' });
}
