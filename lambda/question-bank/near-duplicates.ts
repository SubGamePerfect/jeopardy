import { QuestionRecord } from './records';

export interface NearDuplicate {
  first: string;
  second: string;
  similarity: number;
}

function normalizedWords(text: string): string[] {
  return text.normalize('NFKC').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? [];
}

function shingles(words: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (let index = 0; index + 1 < words.length; index++) result.add(`${words[index]} ${words[index + 1]}`);
  return result;
}

export function findNearDuplicates(questions: readonly QuestionRecord[], comparisonLimit = 1_000_000): NearDuplicate[] {
  if (!Number.isSafeInteger(comparisonLimit) || comparisonLimit < 1) throw new Error('Invalid comparison limit');
  const unique = new Map(questions.map(question => [question.id, question]));
  const index = new Map<string, Set<string>>();
  const sets = new Map<string, Set<string>>();
  const matches: NearDuplicate[] = [];
  let comparisons = 0;
  for (const question of [...unique.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const words = normalizedWords(question.clue);
    const answer = normalizedWords(question.answer).join(' ');
    if (words.length < 4 || !answer) continue;
    const current = shingles(words);
    const candidates = new Set<string>();
    for (const shingle of current) {
      const key = JSON.stringify([answer, shingle]);
      for (const id of index.get(key) ?? []) candidates.add(id);
    }
    for (const id of candidates) {
      if (++comparisons > comparisonLimit) throw new Error('Near-duplicate comparison limit exceeded');
      const previous = sets.get(id);
      if (!previous) throw new Error('Near-duplicate index is inconsistent');
      let overlap = 0;
      for (const shingle of current) if (previous.has(shingle)) overlap++;
      const similarity = overlap / (previous.size + current.size - overlap);
      if (similarity >= 0.8) matches.push({ first: id, second: question.id, similarity });
    }
    sets.set(question.id, current);
    for (const shingle of current) {
      const key = JSON.stringify([answer, shingle]);
      const ids = index.get(key) ?? new Set<string>();
      ids.add(question.id);
      index.set(key, ids);
    }
  }
  return matches;
}
