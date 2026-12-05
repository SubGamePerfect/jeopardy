import type { QuickEventReplay } from '../frontend/src/hooks/quickEventReplay.js' with { 'resolution-mode': 'import' };

const { applyQuickEventPage }: typeof import('../frontend/src/hooks/quickEventReplay.js', {
  with: { 'resolution-mode': 'import' }
}) = require('../frontend/src/hooks/quickEventReplay');

describe('quick game event replay', () => {
  const empty: QuickEventReplay = { cursor: 0, latestSequence: 0, notice: null };

  test('does not turn answer results into notices and clears session notices on the next clue', () => {
    const withNotice: QuickEventReplay = { ...empty, notice: 'Some questions may have been seen by a player before.' };
    const answered = applyQuickEventPage(withNotice, {
      events: [{ sequence: 1, type: 'answer_incorrect', playerName: 'A' },
        { sequence: 2, type: 'answer_correct', playerName: 'B', answer: 'Correct' }],
      nextSequence: 2, latestSequence: 3,
    });
    expect(answered).toEqual({ cursor: 2, latestSequence: 3, notice: withNotice.notice });
    const older = applyQuickEventPage(answered, {
      events: [{ sequence: 2, type: 'answer_correct', playerName: 'B', answer: 'Correct' }],
      nextSequence: 2, latestSequence: 2,
    });
    expect(older).toEqual(answered);
    const next = applyQuickEventPage(older, {
      events: [{ sequence: 3, type: 'clue_presented' }], nextSequence: 3, latestSequence: 3,
    });
    expect(next).toEqual({ cursor: 3, latestSequence: 3, notice: null });
  });

  test('rejects gaps and inconsistent page cursors without advancing', () => {
    expect(() => applyQuickEventPage(empty, {
      events: [{ sequence: 2, type: 'game_started' }], nextSequence: 2, latestSequence: 2,
    })).toThrow('incomplete');
    expect(() => applyQuickEventPage(empty, {
      events: [{ sequence: 1, type: 'game_started' }], nextSequence: 2, latestSequence: 2,
    })).toThrow('Invalid');
    expect(() => applyQuickEventPage(empty, {
      events: [], nextSequence: 1, latestSequence: 1,
    })).toThrow('Invalid');
    expect(() => applyQuickEventPage(empty, {
      events: [{ sequence: 1, type: 'game_started' }, { sequence: 3, type: 'clue_presented' }],
      nextSequence: 3, latestSequence: 3,
    })).toThrow('Invalid');
    expect(() => applyQuickEventPage(empty, {
      events: [{ sequence: 1, type: 'game_started' }], nextSequence: 1, latestSequence: 0,
    })).toThrow('Invalid');
    expect(empty).toEqual({ cursor: 0, latestSequence: 0, notice: null });
  });
});
