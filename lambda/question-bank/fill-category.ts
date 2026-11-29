import { Category, Question } from '../shared/types';
import { questionFingerprint } from './records';
import { Candidate, QuestionValue, QUESTION_VALUES, selectQuestions } from './selection';

export interface FilledCategory {
  category: Category;
  selected: Candidate[];
  repeatedParticipantHistory: boolean;
}

export function fillEmptyCategorySlots(
  category: Category,
  categoryId: string,
  candidates: readonly Candidate[],
  options: { excludedIds?: ReadonlySet<string>; randomIndex?: (upperExclusive: number) => number } = {},
): FilledCategory {
  const values = new Set<QuestionValue>();
  for (const question of category.questions) {
    if (!QUESTION_VALUES.includes(question.value) || values.has(question.value)) {
      throw new Error('Category has invalid or duplicate question values');
    }
    values.add(question.value);
  }

  const emptyValues = QUESTION_VALUES.filter(value => {
    const question = category.questions.find(item => item.value === value);
    return !question || (!question.clue.trim() && !question.answer.trim());
  });
  const excludedIds = new Set(options.excludedIds);
  for (const question of category.questions) {
    if (question.clue.trim() && question.answer.trim()) {
      excludedIds.add(questionFingerprint(question.clue, question.answer));
    }
  }
  const result = selectQuestions(candidates, categoryId, emptyValues, { ...options, excludedIds });
  const generated: Question[] = result.questions.map(candidate => ({
    value: candidate.value,
    clue: candidate.question.clue,
    answer: candidate.question.answer,
  }));
  const questions = category.questions.filter(question => !emptyValues.includes(question.value));
  return {
    category: { ...category, questions: [...questions, ...generated].sort((a, b) => a.value - b.value) },
    selected: result.questions,
    repeatedParticipantHistory: result.repeatedParticipantHistory,
  };
}
