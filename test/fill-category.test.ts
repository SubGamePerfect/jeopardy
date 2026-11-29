import { createQuestionRecord } from '../lambda/question-bank/records';
import { fillEmptyCategorySlots } from '../lambda/question-bank/fill-category';
import { Candidate, QuestionShortageError } from '../lambda/question-bank/selection';
import { Category } from '../lambda/shared/types';

function candidate(value: Candidate['value']): Candidate {
  return {
    question: createQuestionRecord({
      source: { dataset: 'triviaqa', datasetVersion: 'test', recordId: `${value}` },
      clue: `Generated clue ${value}`, answer: `Generated answer ${value}`,
    }),
    categoryId: 'history', value,
  };
}

describe('fill empty category slots', () => {
  const category: Category = {
    name: 'History', slug: 'history', questions: [
      { value: 100, clue: 'Existing clue', answer: 'Existing answer' },
      { value: 200, clue: 'Partial clue', answer: '' },
      { value: 300, clue: '', answer: 'Partial answer' },
      { value: 400, clue: '  ', answer: '' },
    ],
  };

  test('preserves complete and partial content and fills only empty slots', () => {
    const result = fillEmptyCategorySlots(category, 'history', [candidate(400), candidate(500)]);
    expect(result.category.questions).toEqual([
      ...category.questions.slice(0, 3),
      { value: 400, clue: 'Generated clue 400', answer: 'Generated answer 400' },
      { value: 500, clue: 'Generated clue 500', answer: 'Generated answer 500' },
    ]);
    expect(category.questions).toHaveLength(4);
    expect(result.selected).toHaveLength(2);
  });

  test('does not silently return a partial category on shortage', () => {
    expect(() => fillEmptyCategorySlots(category, 'history', [candidate(400)])).toThrow(QuestionShortageError);
  });

  test('rejects duplicate existing slots', () => {
    const invalid = { ...category, questions: [...category.questions, category.questions[0]] };
    expect(() => fillEmptyCategorySlots(invalid, 'history', [])).toThrow('duplicate');
  });

  test('does not repeat a manually entered question', () => {
    const duplicate = candidate(400);
    const withDuplicate = {
      ...category,
      questions: category.questions.map(question => question.value === 100
        ? { ...question, clue: duplicate.question.clue, answer: duplicate.question.answer }
        : question),
    };
    expect(() => fillEmptyCategorySlots(withDuplicate, 'history', [duplicate, candidate(500)]))
      .toThrow(QuestionShortageError);
  });
});
