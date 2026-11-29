import { findNearDuplicates } from '../lambda/question-bank/near-duplicates';
import { createQuestionRecord } from '../lambda/question-bank/records';

function question(id: string, clue: string, answer: string) {
  return createQuestionRecord({
    source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: id }, clue, answer,
  });
}

describe('near-duplicate review', () => {
  test('finds normalized rewordings with the same answer, without merging records', () => {
    const first = question('1', 'Which famous scientist discovered this important new element?', 'Marie Curie');
    const second = question('2', 'Which famous scientist discovered this important new element!', 'Marie Curie');
    const third = question('3', 'Which famous scientist discovered this important new element?', 'Someone else');
    const result = findNearDuplicates([first, second, third, first]);
    expect(result).toHaveLength(1);
    expect(new Set([result[0].first, result[0].second])).toEqual(new Set([first.id, second.id]));
    expect(result[0].similarity).toBe(1);
  });

  test('fails explicitly when the comparison limit is reached', () => {
    const candidates = [
      question('1', 'Which famous scientist discovered this important new element?', 'Marie Curie'),
      question('2', 'Which famous scientist discovered this important new element!', 'Marie Curie'),
      question('3', 'Which famous scientist discovered this important new element.', 'Marie Curie'),
    ];
    expect(() => findNearDuplicates(candidates, 1)).toThrow('comparison limit');
  });
});
