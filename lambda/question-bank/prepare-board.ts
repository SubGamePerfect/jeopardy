import { randomInt } from 'crypto';
import { BankCategory, BoardShortageError, categoryNameKey, generateBoard } from './generate';
import { Candidate, QuestionValue, QUESTION_VALUES } from './selection';

export interface BoardBank {
  categories(): Promise<BankCategory[]>;
  candidates(category: BankCategory, values: readonly QuestionValue[], userIds: readonly string[]): Promise<Candidate[]>;
}

const CATEGORY_PROBE_LIMIT = 20;
const CATEGORY_READ_CONCURRENCY = 4;

export async function prepareBoard(
  bank: BoardBank,
  historyIds: readonly string[],
  random: (upperExclusive: number) => number = randomInt,
) {
  if (!historyIds.length || historyIds.some(id => !id.trim())) throw new Error('Invalid board history identities');
  const categories = [...await bank.categories()];
  if (categories.length < 5) throw new BoardShortageError('Not enough question bank categories');
  const versions = new Set(categories.map(category => category.id.split('#')[0]));
  if (versions.size !== 1 || categories.some(category => !/^[^#]+#[^#]+$/.test(category.id))) {
    throw new Error('Invalid question bank version');
  }
  for (let i = categories.length - 1; i > 0; i--) {
    const index = random(i + 1);
    if (!Number.isInteger(index) || index < 0 || index > i) throw new Error('Invalid random category index');
    [categories[i], categories[index]] = [categories[index], categories[i]];
  }
  const distinct: BankCategory[] = [];
  const alternatives: BankCategory[] = [];
  const names = new Set<string>();
  for (const category of categories) {
    const key = categoryNameKey(category.name);
    if (names.has(key)) alternatives.push(category);
    else {
      names.add(key);
      distinct.push(category);
    }
  }
  const groups = new Set<string>();
  const onePerGroup = distinct.filter(category => {
    if (!category.group || groups.has(category.group)) return false;
    groups.add(category.group);
    return true;
  });
  const sampled = (onePerGroup.length >= 5 ? onePerGroup : [...distinct, ...alternatives]).slice(0, CATEGORY_PROBE_LIMIT);
  const candidates: Candidate[] = [];
  for (let offset = 0; offset < sampled.length; offset += CATEGORY_READ_CONCURRENCY) {
    const batch = sampled.slice(offset, offset + CATEGORY_READ_CONCURRENCY);
    const results = await Promise.all(batch.map(async category => {
      const found = await bank.candidates(category, QUESTION_VALUES, historyIds);
      if (found.some(candidate => candidate.categoryId !== category.id)) {
        throw new Error('Question bank returned a mismatched category');
      }
      return found;
    }));
    candidates.push(...results.flat());
  }
  return { board: generateBoard(sampled, candidates, random), bankVersion: [...versions][0] };
}
