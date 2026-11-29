import { createPublicGameEvent, EventEnvelope } from '../lambda/game/events';

const envelope: EventEnvelope = {
  version: 1, eventId: 'event-1', roomCode: 'ABCD', sequence: 1, occurredAt: '2026-01-01T00:00:00.000Z',
};
const clue = { questionId: 'q1', category: 'History', value: 100 as const };

describe('public game events', () => {
  test('removes unexpected answer-bearing fields from unrevealed events', () => {
    const unsafeClue = { ...clue, answer: 'secret', context: 'secret context' };
    const unsafePayload = { type: 'answer_incorrect' as const, clue: unsafeClue, playerName: 'Player', answer: 'secret' };
    const event = createPublicGameEvent(envelope, unsafePayload);
    expect(event).toEqual({ ...envelope, type: 'answer_incorrect', clue, playerName: 'Player' });
    expect(JSON.stringify(event)).not.toContain('secret');
  });

  test('includes the answer only in public reveal or correct events', () => {
    expect(createPublicGameEvent(envelope, { type: 'answer_revealed', clue, answer: 'Answer' }))
      .toMatchObject({ type: 'answer_revealed', answer: 'Answer' });
    expect(createPublicGameEvent(envelope, { type: 'answer_correct', clue, answer: 'Answer', playerName: 'Player' }))
      .toMatchObject({ type: 'answer_correct', answer: 'Answer' });
  });

  test('retains the optional question revision but strips extra clue fields', () => {
    const revisionClue = { ...clue, questionRevision: 'revision-1', answer: 'secret' };
    const event = createPublicGameEvent(envelope, { type: 'clue_presented', clue: revisionClue, clueText: 'Clue' });
    expect(event).toMatchObject({ clue: { ...clue, questionRevision: 'revision-1' } });
    expect(JSON.stringify(event)).not.toContain('secret');
  });

  test('validates envelope sequence and timestamp', () => {
    expect(() => createPublicGameEvent({ ...envelope, sequence: 0 }, { type: 'game_started' })).toThrow('Invalid');
    expect(() => createPublicGameEvent({ ...envelope, occurredAt: 'invalid' }, { type: 'game_started' })).toThrow('Invalid');
  });
});
