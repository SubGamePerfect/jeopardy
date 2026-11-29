import type { QuickEventReplay } from '../frontend/src/hooks/quickEventReplay.js' with { 'resolution-mode': 'import' };

const { applyQuickEventPage }: typeof import('../frontend/src/hooks/quickEventReplay.js', {
  with: { 'resolution-mode': 'import' }
}) = require('../frontend/src/hooks/quickEventReplay');

describe('quick game event replay', () => {
  const empty: QuickEventReplay = { cursor: 0, latestSequence: 0, notice: null };

  test('keeps old answer notices hidden until all pages for the latest state are processed', () => {
    const first = applyQuickEventPage(empty, {
      events: [{ sequence: 1, type: 'answer_correct', playerName: 'A', answer: 'Old answer' }],
      nextSequence: 1, latestSequence: 2,
    });
    expect(first).toEqual({ cursor: 1, latestSequence: 2, notice: 'A got it!' });
    const second = applyQuickEventPage(first, {
      events: [{ sequence: 2, type: 'clue_presented' }], nextSequence: 2, latestSequence: 2,
    });
    expect(second).toEqual({ cursor: 2, latestSequence: 2, notice: null });
  });

  test('preserves the highest observed sequence across out-of-order responses and ignores duplicates', () => {
    const first = applyQuickEventPage(empty, {
      events: [{ sequence: 1, type: 'answer_incorrect', playerName: 'A' }],
      nextSequence: 1, latestSequence: 3,
    });
    const older = applyQuickEventPage(first, {
      events: [{ sequence: 1, type: 'answer_incorrect', playerName: 'A' }],
      nextSequence: 1, latestSequence: 1,
    });
    expect(older).toEqual(first);
    const caughtUp = applyQuickEventPage(older, {
      events: [{ sequence: 2, type: 'clue_presented' },
        { sequence: 3, type: 'answer_correct', playerName: 'B', answer: 'Correct' }],
      nextSequence: 3, latestSequence: 3,
    });
    expect(caughtUp).toEqual({ cursor: 3, latestSequence: 3, notice: 'B got it!' });
  });

  test('keeps the correct-player notice after reveal across event pages without duplicating the answer', () => {
    const correct = applyQuickEventPage(empty, {
      events: [{ sequence: 1, type: 'answer_correct', playerName: 'A', answer: 'Correct' }],
      nextSequence: 1, latestSequence: 2,
    });
    const revealed = applyQuickEventPage(correct, {
      events: [{ sequence: 2, type: 'answer_revealed', answer: 'Correct' }],
      nextSequence: 2, latestSequence: 2,
    });
    expect(revealed.notice).toBe('A got it!');
    expect(revealed.notice).not.toContain('Correct');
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
