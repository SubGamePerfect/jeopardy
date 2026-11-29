import { Category } from '../shared/types';

export function boardForAudience(board: readonly Category[], host: boolean) {
  if (host) return board;
  return board.map(category => ({
    name: category.name,
    slug: category.slug,
    questions: category.questions.map(question => ({ value: question.value })),
  }));
}
