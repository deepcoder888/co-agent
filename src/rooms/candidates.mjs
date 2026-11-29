import fs from 'node:fs/promises';
import { conceptMapFile } from '../chat/rewrite.mjs';

export function tokens(text) {
  return (String(text).normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[\p{Script=Latin}\p{N}]+/gu) || [])
    .flatMap(word => {
      const chars = Array.from(word);
      return /\p{Script=Han}/u.test(word) ? chars.slice(1).map((c, i) => chars[i] + c) : chars.length >= 3 ? [word] : [];
    });
}
const mapText = (maps, id) => (maps instanceof Map ? maps.get(id) : maps?.[id]) || '';
export function rankBooks(query, books, maps) {
  const docs = books.map(book => {
    const map = mapText(maps, book.id), words = tokens([book.book?.title, book.book?.author, book.primary, book.book?.blurb, book.description, map].filter(Boolean).join(' '));
    const counts = new Map(); for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    const concepts = map.split(/\r?\n/).filter(line => line.startsWith('## '))
      .map(line => line.slice(3).replace(/^C\d+\s*[.、:：)）\-—]?\s*/iu, '').trim()).filter(Boolean).slice(0, 3);
    return { id: book.id, words, counts, concepts };
  });
  const average = docs.reduce((sum, d) => sum + d.words.length, 0) / (docs.length || 1) || 1;
  const terms = [...new Set(tokens(query))], frequencies = new Map(terms.map(term => [term, docs.filter(d => d.counts.has(term)).length]));
  return docs.map(d => ({ id: d.id, concepts: d.concepts, score: terms.reduce((score, term) => {
    const tf = d.counts.get(term) || 0, df = frequencies.get(term);
    return score + Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * d.words.length / average));
  }, 0) })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export async function candidatesFor(query, books, config, { readFile = fs.readFile } = {}) {
  const maps = new Map(await Promise.all(books.map(async book => {
    const file = conceptMapFile(config, book.id);
    return [book.id, file ? await readFile(file, 'utf8').catch(() => '') : ''];
  })));
  // The ranking only marks the best literal matches; every book stays in the catalog with its concepts (2026-11-29: a
  // live consult on "knowing what to do but not doing it" ranked the habit book 78th of 156, so a cut lost it).
  const ranked = rankBooks(query, books, maps), concepts = new Map(ranked.map(r => [r.id, r.concepts]));
  const ranking = ranked.filter(r => r.score > 0).slice(0, config.rooms?.candidateCount ?? 12).map(({ id, score }) => ({ id, score }));
  return { books: books.map(b => ({ ...b, concepts: concepts.get(b.id) })), ranking };
}
