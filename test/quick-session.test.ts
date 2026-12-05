import { QuickCategory, QuickPlayer, startQuickGame } from '../lambda/game/quick-game';
import { newQuickSession, QuickSession, startQuickSession, transitionQuickSession } from '../lambda/game/quick-session';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const timing = { chooseMs: 100, buzzMs: 200, answerMs: 300 };
const random = () => 0;
const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
  name: `Category ${i}`, slug: `c${i}`,
  questions: QUESTION_VALUES.map(value => ({
    id: `${i}-${value}`, value, clue: `Clue ${i} ${value}`, answer: `Secret ${i} ${value}`, aliases: [],
  })),
}));
const players: QuickPlayer[] = [
  { id: 'one', name: 'One', score: 0, connected: true },
  { id: 'two', name: 'Two', score: 0, connected: true },
];

describe('quick game session clock and events', () => {
  test('starts with ordered public game and chooser events', () => {
    const result = startQuickSession('ABCD', startQuickGame(board, players, random), 1000, timing);
    expect(result.events.map(event => event.type)).toEqual(['game_started', 'chooser_selected']);
    expect(result.events.map(event => event.sequence)).toEqual([1, 2]);
    expect(result.session.eventSequence).toBe(2);
    expect(JSON.stringify(result.events)).not.toContain('Secret');
    const next = transitionQuickSession('ABCD', result.session, {
      type: 'select', playerId: 'one', categorySlug: 'c0', value: 100,
    }, 1001, timing, random);
    expect(next.events.map(event => event.sequence)).toEqual([3, 4]);
    expect(next.events.map(event => event.eventId)).toEqual(
      [3, 4].map(sequence => `ABCD#${result.session.eventStreamId}#${sequence}`),
    );
    expect(next.session.eventStreamId).toBe(result.session.eventStreamId);
  });

  test('uses distinct event IDs when a room code is reused', () => {
    const game = startQuickGame(board, players, random);
    const first = startQuickSession('ABCD', game, 1000, timing);
    const second = startQuickSession('ABCD', game, 1000, timing);
    expect(first.session.eventStreamId).not.toBe(second.session.eventStreamId);
    expect(first.events[0].eventId).not.toBe(second.events[0].eventId);
    expect(first.events.map(event => event.eventId)).toEqual(
      [1, 2].map(sequence => `ABCD#${first.session.eventStreamId}#${sequence}`),
    );
  });

  test('produces ordered public events and never reveals answers to a wrong attempt', () => {
    let session = newQuickSession(startQuickGame(board, players, random), 1000, timing);
    const selected = transitionQuickSession('ABCD', session, { type: 'select', playerId: 'one', categorySlug: 'c0', value: 100 }, 1001, timing, random);
    expect(selected.events.map(event => event.type)).toEqual(['clue_selected', 'clue_presented']);
    expect(selected.events.map(event => event.sequence)).toEqual([1, 2]);
    expect(selected.session.deadline).toBe(1201);
    session = transitionQuickSession('ABCD', selected.session, { type: 'buzz', playerId: 'one' }, 1002, timing, random).session;
    const wrong = transitionQuickSession('ABCD', session, { type: 'answer', playerId: 'one', answer: 'incorrect' }, 1003, timing, random);
    expect(wrong.events.map(event => event.type)).toEqual(['answer_incorrect', 'scores_updated']);
    expect(JSON.stringify(wrong.events)).not.toContain('Secret');
    expect(wrong.session.interlude).toEqual({ outcome: 'incorrect', next: 'steal', value: 100, until: 4003,
      playerId: 'one', playerName: 'One', scoreDelta: -100 });
    expect(() => transitionQuickSession('ABCD', wrong.session, { type: 'buzz', playerId: 'two' }, 4002, timing, random))
      .toThrow('Wait for the next clue');
    session = transitionQuickSession('ABCD', wrong.session, { type: 'buzz', playerId: 'two' }, 4003, timing, random).session;
    expect(session.interlude).toBeUndefined();
    const right = transitionQuickSession('ABCD', session, { type: 'answer', playerId: 'two', answer: 'Secret 0 100' }, 4004, timing, random);
    expect(right.events.map(event => event.type)).toEqual(['answer_correct', 'answer_revealed', 'scores_updated', 'chooser_selected']);
    expect(right.events.map(event => event.sequence)).toEqual([7, 8, 9, 10]);
    expect(right.session.interlude).toMatchObject({ outcome: 'correct', next: 'board', answer: 'Secret 0 100', until: 8004, scoreDelta: 100 });
    expect(right.session.deadline).toBe(8104);
  });

  test('reveals the answer after an unanswered clue and keeps the moment across a reconnect', () => {
    let session = newQuickSession(startQuickGame(board, players, random), 1000, timing);
    session = transitionQuickSession('ABCD', session, { type: 'select', playerId: 'one', categorySlug: 'c0', value: 100 }, 1001, timing, random).session;
    const expired = transitionQuickSession('ABCD', session, { type: 'expire' }, 1201, timing, random);
    expect(expired.session.interlude).toEqual({ outcome: 'unanswered', next: 'board', value: 100, until: 5701, answer: 'Secret 0 100' });
    expect(expired.session.deadline).toBe(5801);
    const back = transitionQuickSession('ABCD', expired.session, { type: 'reconnect', playerId: 'two' }, 1300, timing, random);
    expect(back.session.interlude).toEqual(expired.session.interlude);
  });

  test('includes a question revision on clue events when available without revealing answers', () => {
    const revised = board.map((category, index) => index !== 0 ? category : {
      ...category, questions: category.questions.map(question => ({ ...question, revision: 'revision-1' })),
    });
    const session = newQuickSession(startQuickGame(revised, players, random), 1000, timing);
    const selected = transitionQuickSession('ABCD', session, {
      type: 'select', playerId: 'one', categorySlug: 'c0', value: 100,
    }, 1001, timing, random);
    expect(selected.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'clue_presented', clue: expect.objectContaining({ questionRevision: 'revision-1' }) }),
    ]));
    expect(JSON.stringify(selected.events)).not.toContain('Secret');
    const legacy = transitionQuickSession('ABCD', newQuickSession(startQuickGame(board, players, random), 1000, timing), {
      type: 'select', playerId: 'one', categorySlug: 'c0', value: 100,
    }, 1001, timing, random);
    expect(legacy.events[0]).not.toHaveProperty('clue.questionRevision');
  });

  test('enforces server timestamps and automatically selects a clue on expiry', () => {
    const session = newQuickSession(startQuickGame(board, players, random), 1000, timing);
    expect(() => transitionQuickSession('ABCD', session, { type: 'expire' }, 1099, timing, random)).toThrow('not expired');
    expect(() => transitionQuickSession('ABCD', session, { type: 'select', playerId: 'one', categorySlug: 'c0', value: 100 }, 1100, timing, random)).toThrow('expired');
    const result = transitionQuickSession('ABCD', session, { type: 'expire' }, 1100, timing, random);
    expect(result.session.game.active).toEqual({ categorySlug: 'c0', value: 100 });
    expect(result.events.map(event => event.type)).toEqual(['clue_selected', 'clue_presented']);
  });

  test('does not extend the active timer on a player reconnect', () => {
    const session = newQuickSession(startQuickGame(board, players, random), 1000, timing);
    const result = transitionQuickSession('ABCD', session, { type: 'reconnect', playerId: 'two' }, 1050, timing, random);
    expect(result.session.deadline).toBe(1100);
  });

  test('expires the old phase before processing a late disconnect in one revision', () => {
    const session = newQuickSession(startQuickGame(board, players, random), 1000, timing);
    const disconnected = transitionQuickSession('ABCD', session, { type: 'disconnect', playerId: 'one' }, 1100, timing, random);
    expect(disconnected.session.game.players[0].connected).toBe(false);
    expect(disconnected.session.game.phase).toBe('buzzing');
    expect(disconnected.session.deadline).toBe(1300);
    expect(disconnected.session.revision).toBe(1);
    expect(disconnected.events.map(event => event.type)).toEqual(['clue_selected', 'clue_presented']);
  });

  test('applies an expired answer penalty before processing a late disconnect', () => {
    let session = newQuickSession(startQuickGame(board, players, random), 1000, timing);
    session = transitionQuickSession('ABCD', session, {
      type: 'select', playerId: 'one', categorySlug: 'c0', value: 100,
    }, 1001, timing, random).session;
    session = transitionQuickSession('ABCD', session, { type: 'buzz', playerId: 'one' }, 1002, timing, random).session;
    const result = transitionQuickSession('ABCD', session, { type: 'disconnect', playerId: 'one' }, 1302, timing, random);
    expect(result.session.revision).toBe(session.revision + 1);
    expect(result.session.game.players[0]).toMatchObject({ connected: false, score: -100 });
    expect(result.session.game.phase).toBe('buzzing');
    expect(result.events.map(event => event.type)).toEqual(['answer_timeout', 'scores_updated']);
    expect(JSON.stringify(result.events)).not.toContain('Secret');
  });

  test('uses per-session timing for the steal window and can disable the wrong-answer penalty', () => {
    const custom = { chooseMs: 100, buzzMs: 200, answerMs: 300, stealMs: 50 };
    let session: QuickSession = { ...newQuickSession(startQuickGame(board, players, random), 1000, custom),
      timing: custom, wrongAnswerPenalty: false };
    session = transitionQuickSession('ABCD', session, { type: 'select', playerId: 'one', categorySlug: 'c0', value: 100 }, 1001, timing, random).session;
    expect(session.deadline).toBe(1201);
    session = transitionQuickSession('ABCD', session, { type: 'buzz', playerId: 'one' }, 1002, timing, random).session;
    const wrong = transitionQuickSession('ABCD', session, { type: 'answer', playerId: 'one', answer: 'nope' }, 1003, timing, random);
    expect(wrong.session.game.phase).toBe('buzzing');
    expect(wrong.session.deadline).toBe(4053);
    expect(wrong.session.game.players.map(player => player.score)).toEqual([0, 0]);
    expect(wrong.session.timing).toEqual(custom);
    expect(wrong.session.interlude).toMatchObject({ scoreDelta: 0 });
    session = transitionQuickSession('ABCD', wrong.session, { type: 'buzz', playerId: 'two' }, 4004, timing, random).session;
    const expired = transitionQuickSession('ABCD', session, { type: 'expire' }, 4304, timing, random);
    expect(expired.session.game.players.map(player => player.score)).toEqual([0, 0]);
  });
});

