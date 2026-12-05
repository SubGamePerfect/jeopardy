import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { startQuickLobby } from '../lambda/game/quick-start';
import { quickGamePublicState } from '../lambda/game/quick-game';
import { transitionQuickSession } from '../lambda/game/quick-session';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';
import { savedBoardCategories } from '../lambda/game/saved-board';
import { parseQuickSettings } from '../lambda/game/quick-settings';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick start orchestration', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const display = newRoomCapability();
  const room = {
    mode: 'quick', status: 'lobby', ttl: 5000, lobbyRevision: 1, playerCount: 1,
    displayCapabilityHash: capabilityDigest(display),
  };
  const categories = Array.from({ length: 5 }, (_, i) => ({ id: `v1#c${i}`, name: `Cat ${i}`, slug: `c${i}` }));
  const bank = {
    categories: async () => categories,
    candidates: async (category: typeof categories[number]) => QUESTION_VALUES.map(value => ({
      categoryId: category.id, value, question: createQuestionRecord({
        source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
        clue: `Clue ${category.id} ${value}`, answer: `Secret ${category.id} ${value}`,
      }),
    })),
  };
  const timing = { chooseMs: 100, buzzMs: 100, answerMs: 100 };
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: room };
      if (command instanceof QueryCommand) return { Items: [{
        playerId: 'player', name: 'Player', historyId: `BROWSER#${'a'.repeat(64)}`, ttl: room.ttl, connectionId: 'conn',
      }] };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected request');
    });
  });

  test('checks display capability, freezes membership and starts the clock after generation', async () => {
    const times = [1000, 1001, 1500];
    const result = await startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display,
      timing, () => times.shift()!, upper => upper - 1);
    expect(result.session.deadline).toBe(1600);
    expect(result.events.map(event => event.type)).toEqual(['game_started', 'chooser_selected']);
    expect(JSON.stringify(quickGamePublicState(result.session.game))).not.toContain('Secret');
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems[0].Update.ExpressionAttributeValues[':revision']).toBe(1);
    expect(transaction.input.TransactItems[1].ConditionCheck.ExpressionAttributeValues[':version']).toBe('v1');
  });

  test('draws generated boards at the room difficulty, defaulting older rooms to party', async () => {
    const settings = { buzzSeconds: 30, answerSeconds: 40, stealSeconds: 15, wrongAnswerPenalty: true };
    const spied = { ...bank, candidates: jest.fn(bank.candidates) };
    for (const [quickSettings, expected] of [[{ ...settings, difficulty: 'classic' }, 'classic'], [settings, 'party']] as const) {
      spied.candidates.mockClear();
      mockSend.mockImplementation(async command => {
        if (command instanceof GetCommand) return { Item: { ...room, quickSettings } };
        if (command instanceof QueryCommand) return { Items: [{
          playerId: 'player', name: 'Player', historyId: `BROWSER#${'a'.repeat(64)}`, ttl: room.ttl, connectionId: 'conn',
        }] };
        if (command instanceof TransactWriteCommand) return {};
        throw new Error('Unexpected request');
      });
      await startQuickLobby(db, 'games', 'bank', spied, 'ABCD', display, timing, () => 1000, upper => upper - 1);
      expect(spied.candidates.mock.calls.every(call => (call as unknown[])[3] === expected)).toBe(true);
    }
    expect(() => parseQuickSettings({ ...settings, difficulty: 'impossible' })).toThrow();
  });

  test('never writes a start if display authorization fails', async () => {
    await expect(startQuickLobby(db, 'games', 'bank', bank, 'ABCD', newRoomCapability(),
      timing, () => 1000)).rejects.toThrow('authorization');
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('guards the display connection in the start transaction', async () => {
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { ...room, quickDisplayConnectionId: 'display' } };
      if (command instanceof QueryCommand) return { Items: [{
        playerId: 'player', name: 'Player', historyId: `BROWSER#${'a'.repeat(64)}`, ttl: room.ttl, connectionId: 'conn',
      }] };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected request');
    });
    await startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display, timing, () => 1000, () => 0, 'display');
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems[0].Update.ConditionExpression).toContain('quickDisplayConnectionId = :display');
    await expect(startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display, timing, () => 1000, () => 0, 'old'))
      .rejects.toThrow('replaced');
  });

  test('an authorized retry reads the already-started board without regenerating', async () => {
    const first = await startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display,
      timing, () => 1000, upper => upper - 1);
    mockSend.mockReset();
    const active = {
      ...room, status: 'active', quickSession: first.session, quickRevision: first.session.revision,
      quickRepeatedParticipantHistory: first.repeatedParticipantHistory,
    };
    mockSend.mockImplementation(async command => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected request');
      if (command.input.Key?.SK === 'META') return { Item: active };
      if (command.input.Key?.SK === 'EVENT#0000000000000001') return { Item: { event: first.events[0], ttl: room.ttl } };
      if (command.input.Key?.SK === 'EVENT#0000000000000002') return { Item: { event: first.events[1], ttl: room.ttl } };
      throw new Error('Unexpected key');
    });
    const categories = jest.spyOn(bank, 'categories');
    const retry = await startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display, timing, () => 1000);
    expect(retry).toEqual(first);
    expect(categories).not.toHaveBeenCalled();
    await expect(startQuickLobby(db, 'games', 'bank', bank, 'ABCD', newRoomCapability(), timing, () => 1000))
      .rejects.toThrow('authorization');
    mockSend.mockImplementation(async command => command.input.Key?.SK === 'META'
      ? { Item: active } : { Item: { event: first.events[0], ttl: room.ttl - 1 } });
    await expect(startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display, timing, () => 1000))
      .rejects.toThrow('Invalid quick game start events');
    categories.mockRestore();
  });

  test('retries a definite canceled start and rechecks the lobby', async () => {
    let writes = 0;
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: room };
      if (command instanceof QueryCommand) return { Items: [{
        playerId: 'player', name: 'Player', historyId: `BROWSER#${'a'.repeat(64)}`, ttl: room.ttl, connectionId: 'conn',
      }] };
      if (command instanceof TransactWriteCommand) {
        writes++;
        if (writes === 1) throw Object.assign(new Error('canceled'), {
          name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'TransactionConflict' }],
        });
        return {};
      }
      throw new Error('Unexpected request');
    });
    const result = await startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display, timing, () => 1000, () => 0);
    expect(result.events.map(event => event.type)).toEqual(['game_started', 'chooser_selected']);
    expect(writes).toBe(2);
  });

  test('a generated synthetic board can be played through all 25 questions', async () => {
    const result = await startQuickLobby(db, 'games', 'bank', bank, 'ABCD', display,
      timing, () => 1000, upper => upper - 1);
    let session = result.session;
    let now = 1001;
    for (const category of session.game.board) {
      for (const question of category.questions) {
        session = transitionQuickSession('ABCD', session, {
          type: 'select', playerId: 'player', categorySlug: category.slug, value: question.value,
        }, now, timing, () => 0).session;
        expect(JSON.stringify(quickGamePublicState(session.game))).not.toContain(question.answer);
        session = transitionQuickSession('ABCD', session, { type: 'buzz', playerId: 'player' }, now + 1, timing, () => 0).session;
        const answer = transitionQuickSession('ABCD', session, {
          type: 'answer', playerId: 'player', answer: question.answer,
        }, now + 2, timing, () => 0);
        expect(answer.events.some(event => event.type === 'answer_revealed')).toBe(true);
        session = answer.session;
        now = session.interlude!.until;
      }
    }
    expect(session.game.phase).toBe('ended');
    expect(session.interlude).toMatchObject({ outcome: 'correct', next: 'end' });
    expect(session.game.usedQuestionIds).toHaveLength(25);
    expect(session.game.players[0].score).toBe(7500);
  });

  test.each([1, 6])('plays a saved %i-category board unchanged without querying the bank', async count => {
    const savedBoard = savedBoardCategories('my-set', Array.from({ length: count }, (_, i) => ({
      name: `Saved ${i}`, slug: `saved-${i}`,
      questions: QUESTION_VALUES.map(value => ({ value, clue: `Saved clue ${i} ${value}`, answer: `Saved answer ${i} ${value}` })),
    })));
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { ...room, quickSetId: 'my-set', quickBoard: savedBoard,
        quickSettings: { buzzSeconds: 30, answerSeconds: 40, stealSeconds: 15, wrongAnswerPenalty: false } } };
      if (command instanceof QueryCommand) return { Items: [{
        playerId: 'player', name: 'Player', historyId: `BROWSER#${'a'.repeat(64)}`, ttl: room.ttl, connectionId: 'conn',
      }] };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected request');
    });
    const noBank = { categories: jest.fn().mockRejectedValue(new Error('Bank must not be queried')),
      candidates: jest.fn().mockRejectedValue(new Error('Bank must not be queried')) };
    const result = await startQuickLobby(db, 'games', 'bank', noBank, 'ABCD', display, timing, () => 1000, () => 0);
    expect(result.session.game.board).toEqual(savedBoard);
    expect(noBank.categories).not.toHaveBeenCalled();
    expect(result.session.questionSource).toBe('set');
    expect(result.session.timing).toMatchObject({ buzzMs: 30000, answerMs: 40000, stealMs: 15000 });
    expect(result.session.wrongAnswerPenalty).toBe(false);
    const writes = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0].input.TransactItems;
    expect(writes).toHaveLength(3);
    expect(writes[0].Update.UpdateExpression).toContain('REMOVE quickBoard');
    let session = result.session;
    let now = 1001;
    for (const category of savedBoard) {
      for (const question of category.questions) {
        expect(session.game.phase).not.toBe('ended');
        session = transitionQuickSession('ABCD', session, { type: 'select', playerId: 'player', categorySlug: category.slug, value: question.value }, now++, timing, () => 0).session;
        expect(JSON.stringify(quickGamePublicState(session.game))).not.toContain('Saved answer');
        session = transitionQuickSession('ABCD', session, { type: 'buzz', playerId: 'player' }, now++, timing, () => 0).session;
        session = transitionQuickSession('ABCD', session, { type: 'answer', playerId: 'player', answer: question.answer }, now++, timing, () => 0).session;
        now = session.interlude!.until;
      }
    }
    expect(session.game.phase).toBe('ended');
    expect(session.game.usedQuestionIds).toHaveLength(count * 5);
    expect(session.game.players[0].score).toBe(count * 1500);
  });
});
