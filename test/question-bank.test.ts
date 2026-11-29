import { createQuestionRecord, mergeQuestionRecords } from '../lambda/question-bank/records';
import { parseTriviaQaRecord } from '../lambda/question-bank/triviaqa';

const source = { dataset: 'triviaqa' as const, datasetVersion: '1', recordId: 'example-1' };

describe('question bank records', () => {
  test('normalizes whitespace and creates stable fingerprints', () => {
    const first = createQuestionRecord({ source, clue: '  A clue? ', answer: ' An answer ', aliases: ['Another  answer'] });
    const second = createQuestionRecord({ source, clue: 'a  clue?', answer: 'an answer' });

    expect(first.clue).toBe('A clue?');
    expect(first.aliases).toEqual(['Another answer']);
    expect(first.id).toBe(second.id);
    expect(first.revision).not.toBe(second.revision);
  });

  describe('TriviaQA adapter', () => {
    test('extracts question, answer aliases and provenance without copying search results', () => {
      const result = parseTriviaQaRecord({
        QuestionId: 'test-1',
        Question: 'Synthetic clue?',
        Answer: { Value: 'Synthetic answer', Aliases: ['Alternative'] },
        SearchResults: [{ Description: 'Unverified evidence' }],
      }, 'sample-v1');

      expect(result).toMatchObject({
        clue: 'Synthetic clue?',
        answer: 'Synthetic answer',
        aliases: ['Alternative'],
        sources: [{ dataset: 'triviaqa', datasetVersion: 'sample-v1', recordId: 'test-1' }],
      });
      expect(result).not.toHaveProperty('SearchResults');
    });

    test('rejects malformed source fields explicitly', () => {
      expect(() => parseTriviaQaRecord({ Question: 'Clue', Answer: { Value: 'Answer' } }, '1')).toThrow('QuestionId');
      expect(() => parseTriviaQaRecord({
        QuestionId: '1', Question: 'Clue', Answer: { Value: 'Answer', Aliases: 'alias' },
      }, '1')).toThrow('Answer.Aliases');
    });
  });

  test('preserves all distinct source references and aliases when deduplicating', () => {
    const first = createQuestionRecord({ source, clue: 'A clue?', answer: 'Answer', aliases: ['A'] });
    const second = createQuestionRecord({
      source: { dataset: 'searchqa', datasetVersion: '2', recordId: 'example-2' },
      clue: 'a clue?',
      answer: 'answer',
      aliases: ['B', 'A'],
    });
    const merged = mergeQuestionRecords([first, second, first]);

    expect(merged.sources).toHaveLength(2);
    expect(merged.aliases).toEqual(['A', 'B']);
    expect(merged.id).toBe(first.id);
    expect(merged.revision).not.toBe(first.revision);
  });

  test('rejects invalid input and unrelated records', () => {
    expect(() => createQuestionRecord({ source, clue: ' ', answer: 'Answer' })).toThrow('clue');
    expect(() => createQuestionRecord({ source, clue: 'Clue', answer: 'Answer', aliases: [''] })).toThrow('alias');
    expect(() => mergeQuestionRecords([])).toThrow('At least one');
    const a = createQuestionRecord({ source, clue: 'Clue', answer: 'One' });
    const b = createQuestionRecord({ source, clue: 'Clue', answer: 'Two' });
    expect(() => mergeQuestionRecords([a, b])).toThrow('different questions');
  });
});
