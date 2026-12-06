import { randomInt } from 'crypto';
import { Category } from '../shared/types';
import { Candidate, QuestionShortageError, QUESTION_VALUES, selectQuestions, selectQuestionSlots } from './selection';

export interface BankCategory {
  id: string;
  name: string;
  slug: string;
  /** Broad topic group, used to keep a board's categories varied. */
  group?: string;
  /** Share of the topic's pool that is pop-culture or from 2000 on, when the bank has era/audience labels. */
  popularShare?: number;
}

export interface GeneratedCategory {
  category: Category;
  selected: Candidate[];
  repeatedParticipantHistory: boolean;
}

export class BoardShortageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoardShortageError';
  }
}

export function categoryNameKey(name: string): string {
  return name.normalize('NFKC').toLocaleLowerCase('en-US').trim().replace(/\s+/gu, ' ');
}

export function generateCategory(
  bankCategory: BankCategory,
  candidates: readonly Candidate[],
  options: { excludedIds?: ReadonlySet<string>; randomIndex?: (upperExclusive: number) => number } = {},
): GeneratedCategory {
  if (!bankCategory.id.trim() || !bankCategory.name.trim() || !bankCategory.slug.trim()) {
    throw new Error('Invalid bank category');
  }
  const result = selectQuestions(candidates, bankCategory.id, QUESTION_VALUES, options);
  return {
    category: {
      name: bankCategory.name,
      slug: bankCategory.slug,
      questions: result.questions.map(({ value, question }) => ({ value, clue: question.clue, answer: question.answer })),
    },
    selected: result.questions,
    repeatedParticipantHistory: result.repeatedParticipantHistory,
  };
}

export function generateBoard(
  categories: readonly BankCategory[],
  candidates: readonly Candidate[],
  randomIndex: (upperExclusive: number) => number = randomInt,
): { categories: GeneratedCategory[]; repeatedParticipantHistory: boolean } {
  if (categories.some(category => !category.id.trim() || !category.name.trim() || !category.slug.trim())) {
    throw new Error('Invalid bank category');
  }
  if (new Set(categories.map(category => category.id)).size !== categories.length ||
      new Set(categories.map(category => category.slug)).size !== categories.length) {
    throw new Error('Bank categories must have unique IDs and slugs');
  }
  const shuffled = [...categories];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const index = randomIndex(i + 1);
    if (!Number.isInteger(index) || index < 0 || index > i) throw new Error('randomIndex returned an invalid index');
    [shuffled[i], shuffled[index]] = [shuffled[index], shuffled[i]];
  }
  let attempts = 0;
  function search(
    pool: readonly Candidate[], eligible: readonly BankCategory[], chosen: BankCategory[], start: number,
  ): GeneratedCategory[] | undefined {
    if (++attempts > 10000) throw new Error('Board selection search limit exceeded');
    const chosenNames = new Set(chosen.map(category => categoryNameKey(category.name)));
    const remainingNames = new Set(eligible.slice(start).map(category => categoryNameKey(category.name))
      .filter(name => !chosenNames.has(name)));
    if (chosen.length + remainingNames.size < 5) return undefined;
    let selection;
    try {
      selection = selectQuestionSlots(pool, chosen.flatMap(category =>
        QUESTION_VALUES.map(value => ({ categoryId: category.id, value }))), { randomIndex });
    } catch (error) {
      if (error instanceof QuestionShortageError) return undefined;
      throw error;
    }
    if (chosen.length === 5) {
      return chosen.map((category, index) => {
        const selected = selection.questions.slice(index * QUESTION_VALUES.length, (index + 1) * QUESTION_VALUES.length);
        return {
          category: {
            name: category.name,
            slug: category.slug,
            questions: selected.map(({ value, question }) => ({ value, clue: question.clue, answer: question.answer })),
          },
          selected,
          repeatedParticipantHistory: selected.some(candidate => candidate.participantLastUsedAt !== undefined),
        };
      });
    }
    for (let index = start; index <= eligible.length - (5 - chosen.length); index++) {
      if (chosenNames.has(categoryNameKey(eligible[index].name))) continue;
      const result = search(pool, eligible, [...chosen, eligible[index]], index + 1);
      if (result) return result;
    }
    return undefined;
  }
  const unseen = candidates.filter(candidate => candidate.participantLastUsedAt === undefined);
  const completeCategories = (pool: readonly Candidate[]) => {
    const coverage = new Map<string, Set<number>>();
    for (const candidate of pool) {
      const values = coverage.get(candidate.categoryId) ?? new Set<number>();
      values.add(candidate.value);
      coverage.set(candidate.categoryId, values);
    }
    return shuffled.filter(category => QUESTION_VALUES.every(value => coverage.get(category.id)?.has(value)));
  };
  const unseenCategories = completeCategories(unseen);
  const allCategories = completeCategories(candidates);
  const rankedCategories = () => allCategories.flatMap(category => {
    try {
      const selected = selectQuestions(candidates, category.id, QUESTION_VALUES, {
        randomIndex: upper => upper - 1,
      });
      return [{ category, repeats: selected.questions.filter(item => item.participantLastUsedAt !== undefined).length }];
    } catch (error) {
      if (error instanceof QuestionShortageError) return [];
      throw error;
    }
  }).sort((a, b) => a.repeats - b.repeats).map(item => item.category);
  const generated = (unseenCategories.length >= 5 ? search(unseen, unseenCategories, [], 0) : undefined) ??
    (allCategories.length >= 5 ? search(candidates, rankedCategories(), [], 0) : undefined);
  if (!generated) throw new BoardShortageError('Unable to generate a complete board from the candidate selection');
  return { categories: generated, repeatedParticipantHistory: generated.some(category => category.repeatedParticipantHistory) };
}
