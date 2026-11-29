import { generateBoard, generateCategory } from '../lambda/question-bank/generate';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { Candidate, QUESTION_VALUES } from '../lambda/question-bank/selection';

const categories = Array.from({ length: 6 }, (_, index) => ({
  id: `c${index}`, slug: `c${index}`, name: `Category ${index}`,
}));
const candidates: Candidate[] = categories.flatMap(category => QUESTION_VALUES.map(value => ({
  categoryId: category.id, value,
  question: createQuestionRecord({
    source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
    clue: `Synthetic clue ${category.id} ${value}`, answer: `Synthetic answer ${category.id} ${value}`,
  }),
})));

describe('board generation', () => {
  test('generates five values in one category', () => {
    const result = generateCategory(categories[0], candidates);
    expect(result.category.questions.map(question => question.value)).toEqual(QUESTION_VALUES);
  });

  test('generates five categories and 25 unique questions', () => {
    const result = generateBoard(categories, candidates, () => 0);
    expect(result.categories).toHaveLength(5);
    expect(new Set(result.categories.flatMap(category => category.selected.map(item => item.question.id))).size).toBe(25);
    expect(result.repeatedParticipantHistory).toBe(false);
  });

  test('skips incomplete categories and rejects an insufficient bank', () => {
    const incomplete = candidates.filter(candidate => candidate.categoryId !== 'c0' || candidate.value !== 500);
    expect(generateBoard(categories, incomplete, () => 0).categories.map(item => item.category.slug)).not.toContain('c0');
    expect(() => generateBoard(categories.slice(0, 4), candidates, () => 0)).toThrow('Unable to generate');
  });

  test('finds a unique assignment across categories instead of consuming a required clue early', () => {
    const five = categories.slice(0, 5);
    const shared = candidates.find(candidate => candidate.categoryId === 'c0' && candidate.value === 100)!;
    const alternate = {
      ...shared,
      question: createQuestionRecord({
        source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: 'alternative' },
        clue: 'Alternative synthetic clue', answer: 'Alternative synthetic answer',
      }),
    };
    const overlapping = candidates
      .filter(candidate => candidate.categoryId !== 'c1' || candidate.value !== 100)
      .concat(alternate, { ...shared, categoryId: 'c1' });
    const board = generateBoard(five, overlapping, upper => upper - 1);
    expect(board.categories[0].selected[0].question.id).toBe(alternate.question.id);
    expect(board.categories[1].selected[0].question.id).toBe(shared.question.id);
    expect(new Set(board.categories.flatMap(category => category.selected.map(item => item.question.id))).size).toBe(25);
  });

  test('tries another category combination when two categories cannot coexist', () => {
    const shared = candidates.find(candidate => candidate.categoryId === 'c0' && candidate.value === 100)!;
    const overlapping = candidates
      .filter(candidate => candidate.categoryId !== 'c1' || candidate.value !== 100)
      .concat({ ...shared, categoryId: 'c1' });
    const board = generateBoard(categories, overlapping, upper => upper - 1);
    expect(board.categories.map(category => category.category.slug)).toEqual(['c0', 'c2', 'c3', 'c4', 'c5']);
  });

  test('chooses distinct visible category names even when source categories have different IDs', () => {
    const named = categories.map((category, index) =>
      index === 1 ? { ...category, name: '  ＣＡＴＥＧＯＲＹ   0 ' } : category);
    const board = generateBoard(named, candidates, upper => upper - 1);
    expect(board.categories.map(item => item.category.slug)).toEqual(['c0', 'c2', 'c3', 'c4', 'c5']);
    expect(() => generateBoard(named.slice(0, 5), candidates, upper => upper - 1))
      .toThrow('Unable to generate a complete board');
  });

  test('tries a later category with the same name when the earlier one conflicts with another clue', () => {
    const named = categories.map((category, index) => index === 1 ? { ...category, name: 'Category 0' } : category);
    const shared = candidates.find(candidate => candidate.categoryId === 'c0' && candidate.value === 100)!;
    const overlapping = candidates
      .filter(candidate => candidate.categoryId !== 'c2' || candidate.value !== 100)
      .concat({ ...shared, categoryId: 'c2' });
    const board = generateBoard(named, overlapping, upper => upper - 1);
    expect(board.categories.map(item => item.category.slug)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
  });

  test('tries other categories before reusing a participant question', () => {
    const history = candidates.map(candidate => candidate.categoryId === 'c0' && candidate.value === 100
      ? { ...candidate, participantLastUsedAt: 123 } : candidate);
    const board = generateBoard(categories, history, upper => upper - 1);
    expect(board.categories.map(category => category.category.slug)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    expect(board.repeatedParticipantHistory).toBe(false);
  });

  test('reports reused questions when no unseen five-category board is possible', () => {
    const history = candidates.map(candidate => candidate.categoryId === 'c0' && candidate.value === 100
      ? { ...candidate, participantLastUsedAt: 123 } : candidate);
    const board = generateBoard(categories.slice(0, 5), history, upper => upper - 1);
    expect(board.repeatedParticipantHistory).toBe(true);
    expect(board.categories).toHaveLength(5);
  });

  test('prefers categories with fewer repeats when an entirely unseen board is unavailable', () => {
    const history = candidates.map(candidate => ({
      ...candidate,
      ...(candidate.categoryId === 'c0' || (candidate.categoryId !== 'c1' && candidate.value === 100)
        ? { participantLastUsedAt: 123 } : {}),
    }));
    const board = generateBoard(categories, history, upper => upper - 1);
    expect(board.categories.map(category => category.category.slug)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    expect(board.categories.flatMap(category => category.selected)
      .filter(candidate => candidate.participantLastUsedAt !== undefined)).toHaveLength(4);
  });

  test('rejects invalid category metadata', () => {
    expect(() => generateBoard([{ ...categories[0], name: ' ' }, ...categories.slice(1)], candidates))
      .toThrow('Invalid bank category');
  });
});
