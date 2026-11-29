import { boardForAudience } from '../lambda/game/public-board';
import { Category } from '../lambda/shared/types';

describe('board visibility', () => {
  const board: Category[] = [{
    name: 'History', slug: 'history',
    questions: [{ value: 100, clue: 'A secret clue', answer: 'A secret answer',
      bankOrigin: { bankVersion: 'v1', questionId: 'private-id', revision: 'private-revision', aliases: ['private-alias'] } }],
  }];
  test('preserves the full board for a host', () => {
    expect(boardForAudience(board, true)).toEqual(board);
  });
  test('shows only categories and values to non-hosts', () => {
    const result = boardForAudience(board, false);
    expect(result).toEqual([{ name: 'History', slug: 'history', questions: [{ value: 100 }] }]);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('private');
  });
});
