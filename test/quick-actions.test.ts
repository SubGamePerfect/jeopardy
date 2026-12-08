import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';
import { applyQuickPlayerAction } from '../lambda/game/quick-actions';
import { buzzQuickGame, QuickCategory, selectQuickQuestion, startQuickGame } from '../lambda/game/quick-game';
import { newQuickSession } from '../lambda/game/quick-session';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('authenticated quick-game actions', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const playerKey = `PLAYER#${'a'.repeat(64)}`;
  const timing = { chooseMs: 100, buzzMs: 100, answerMs: 100 };
  const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
    name: `Category ${i}`, slug: `c${i}`,
    questions: QUESTION_VALUES.map(value => {
      const question = createQuestionRecord({
        source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${i}-${value}` },
        clue: `Clue ${i} ${value}`, answer: `Secret ${i} ${value}`,
      });
      return { id: question.id, value, clue: question.clue, answer: question.answer, aliases: [] };
    }),
  }));
  const initial = newQuickSession(startQuickGame(board, [
    { id: 'one', name: 'One', score: 0, connected: true },
  ], () => 0), 1000, timing);
  const room = {
    mode: 'quick', status: 'active', ttl: 5000, quickRevision: 0, quickSession: initial,
    quickHistoryIds: [`BROWSER#${'a'.repeat(64)}`],
  };
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === 'META') return { Item: room };
        if (command.input.Key?.SK === 'QUICK_CONN#conn') return { Item: { playerKey, ttl: 5000 } };
        if (command.input.Key?.SK === playerKey) return { Item: { playerId: 'one', ttl: 5000, connectionId: 'conn' } };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected request');
    });
  });

  test('derives player identity from the connection and guards it in the transaction', async () => {
    const result = await applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'select', categorySlug: 'c0', value: 100 }, timing, () => 1001, () => 0);
    expect(result.state.active?.clue).toBe('Clue 0 100');
    expect(result.revision).toBe(1);
    expect(result.events.map(event => event.type)).toEqual(['clue_selected', 'clue_presented']);
    expect(JSON.stringify(result)).not.toContain('Secret');
    expect(JSON.stringify(result)).not.toContain('BROWSER#');
    expect(mockSend.mock.calls.filter(([command]) => command instanceof GetCommand)
      .every(([command]) => command.input.ConsistentRead)).toBe(true);
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(true);
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems.some((item: { ConditionCheck?: { ConditionExpression?: string } }) =>
      item.ConditionCheck?.ConditionExpression?.includes('connectionId = :conn'))).toBe(true);
  });

  test('uses the AI judge for answers the matcher rejects', async () => {
    const game = buzzQuickGame(selectQuickQuestion(initial.game, 'one', 'c0', 100), 'one');
    const answering = { ...room, quickSession: { ...initial, game, deadline: 5000 } };
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand && command.input.Key?.SK === 'META') return { Item: answering };
      if (command instanceof GetCommand && command.input.Key?.SK === 'QUICK_CONN#conn') return { Item: { playerKey, ttl: 5000 } };
      if (command instanceof GetCommand) return { Item: { playerId: 'one', ttl: 5000, connectionId: 'conn' } };
      return {};
    });
    const model = jest.fn().mockResolvedValue(true);
    const result = await applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'answer', answer: 'S0-100' }, timing, () => 1001, () => 0, model);
    expect(model).toHaveBeenCalledWith(expect.objectContaining({
      answer: 'Secret 0 100',
      categoryAnswers: QUESTION_VALUES.map(value => `Secret 0 ${value}`),
    }), 'S0-100');
    expect(result.events.map(event => event.type)).toContain('answer_correct');
    expect(result.state.players[0].score).toBe(100);
  });

  test('rejects unknown player, expired action, and a failed transaction', async () => {
    mockSend.mockImplementationOnce(async () => ({ Item: room })).mockImplementationOnce(async () => ({}));
    await expect(applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'buzz' }, timing, () => 1001)).rejects.toThrow('authorization');
    await expect(applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'select', categorySlug: 'c0', value: 100 }, timing, () => 1100)).rejects.toThrow('expired');
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === 'META') return { Item: room };
        if (command.input.Key?.SK === 'QUICK_CONN#conn') return { Item: { playerKey, ttl: 5000 } };
        return { Item: { playerId: 'one', ttl: 5000, connectionId: 'conn' } };
      }
      throw new Error('conflict');
    });
    await expect(applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'select', categorySlug: 'c0', value: 100 }, timing, () => 1001)).rejects.toThrow('conflict');
  });

  test('a replaced connection cannot act', async () => {
    mockSend.mockImplementation(async command => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected write');
      if (command.input.Key?.SK === 'META') return { Item: room };
      if (command.input.Key?.SK === 'QUICK_CONN#conn') return { Item: { playerKey, ttl: 5000 } };
      return { Item: { playerId: 'one', ttl: 5000, connectionId: 'replacement' } };
    });
    await expect(applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'select', categorySlug: 'c0', value: 100 }, timing, () => 1001)).rejects.toThrow('authorization');
    expect(mockSend.mock.calls.every(([command]) => command instanceof GetCommand)).toBe(true);
  });

  test('reloads state after a canceled transaction and reports an invalidated action', async () => {
    let writes = 0;
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === 'META') {
          return { Item: writes ? { ...room, quickSession: {
            ...initial, game: { ...initial.game, chooserId: 'other' },
          } } : room };
        }
        if (command.input.Key?.SK === 'QUICK_CONN#conn') return { Item: { playerKey, ttl: 5000 } };
        return { Item: { playerId: 'one', ttl: 5000, connectionId: 'conn' } };
      }
      writes++;
      throw Object.assign(new Error('canceled'), {
        name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      });
    });
    await expect(applyQuickPlayerAction(db, 'games', 'bank', 'ABCD', 'conn',
      { type: 'select', categorySlug: 'c0', value: 100 }, timing, () => 1001)).rejects.toThrow('cannot select');
    expect(writes).toBe(1);
    expect(mockSend.mock.calls.filter(([command]) => command instanceof GetCommand)).toHaveLength(6);
  });
});
