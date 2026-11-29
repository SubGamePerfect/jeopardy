import { preparePublication, DatasetClearance } from '../lambda/question-bank/publication';
import { createQuestionRecord, Dataset } from '../lambda/question-bank/records';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const datasets: Dataset[] = ['triviaqa', 'searchqa', 'quasar-t'];
const clearances: DatasetClearance[] = datasets.map(dataset => ({
  dataset, version: 'fixture', rightsEvidence: 'test evidence', approvedBy: 'reviewer',
}));
const categories = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `Category ${i}`, slug: `c${i}` }));
const questions = categories.flatMap((category, i) => QUESTION_VALUES.map(value => ({
  categoryId: category.id, value,
  question: createQuestionRecord({
    source: { dataset: datasets[i % 3], datasetVersion: 'fixture', recordId: `${i}-${value}` },
    clue: `Synthetic clue ${i} ${value}`, answer: `Synthetic answer ${i} ${value}`,
  }),
})));

describe('bank publication preparation', () => {
  test('builds versioned storage items and a separate activation marker', () => {
    const result = preparePublication('v1', clearances, categories, questions);
    expect(result.items).toHaveLength(30);
    expect(result.items[0]).toMatchObject({ PK: 'CATALOG#v1', SK: 'CATEGORY#c0' });
    expect(result.items[5]).toMatchObject({ PK: 'CATEGORY#v1#c0#VALUE#100', SK: `QUESTION#${questions[0].question.id}` });
    expect(result.activation).toMatchObject({ PK: 'BANK', SK: 'ACTIVE', status: 'ready', clearedSources: datasets });
  });

  test('marks machine-prepared publications without changing legacy activation markers', () => {
    expect(preparePublication('v1', clearances, categories, questions, 'machine').activation)
      .toMatchObject({ preparation: 'machine' });
    expect(preparePublication('v1', clearances, categories, questions).activation)
      .not.toHaveProperty('preparation');
  });

  test('requires documented rights review for every source', () => {
    expect(() => preparePublication('v1', clearances.slice(0, 2), categories, questions)).toThrow('clearance');
    expect(() => preparePublication('v1', clearances.map(item => ({ ...item, rightsEvidence: '' })), categories, questions)).toThrow('clearance');
  });

  test('rejects source version mismatches, missing values and duplicate assignments', () => {
    expect(() => preparePublication('v1', clearances.map(item => ({ ...item, version: 'wrong' })), categories, questions)).toThrow('uncleared');
    expect(() => preparePublication('v1', clearances, categories, questions.slice(1))).toThrow('question values');
    expect(() => preparePublication('v1', clearances, categories, [...questions, questions[0]])).toThrow('Duplicate');
  });

  test('rejects stale question revisions after an answer variant is changed', () => {
    const changed = { ...questions[0], question: { ...questions[0].question, aliases: ['Changed'] } };
    expect(() => preparePublication('v1', clearances, categories, [changed, ...questions.slice(1)]))
      .toThrow('Invalid curated question');
  });

  test('rejects inconsistent variants of the same question across assignments', () => {
    const question = createQuestionRecord({
      source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: 'other' },
      clue: questions[0].question.clue, answer: questions[0].question.answer, aliases: ['Another answer'],
    });
    expect(() => preparePublication('v1', clearances, categories, [
      ...questions, { categoryId: categories[1].id, value: 100, question },
    ])).toThrow('inconsistent revisions');
  });
});
