import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { startQuickGame, QuickCategory } from '../lambda/game/quick-game';
import { newQuickSession, startQuickSession, transitionQuickSession } from '../lambda/game/quick-session';
import { persistQuickStart, persistQuickTransition } from '../lambda/game/quick-persistence';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';
import { createHash } from 'crypto';
import { expectExpiryExpressionsAliased } from './quick-expression-check';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick game persistence', () => {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
    name: `Category ${i}`, slug: `c${i}`,
    questions: QUESTION_VALUES.map(value => ({
      id: createHash('sha256').update(`${i}-${value}`).digest('hex'),
      value, clue: 'A clue', answer: 'A secret', aliases: [],
    })),
  }));
  const timing = { chooseMs: 100, buzzMs: 100, answerMs: 100 };
  const initial = newQuickSession(startQuickGame(board, [{ id: 'one', name: 'One', score: 0, connected: true }], () => 0), 0, timing);
  const result = transitionQuickSession('ABCD', initial, { type: 'select', playerId: 'one', categorySlug: 'c0', value: 100 }, 1, timing, () => 0);
  const historyIds = [`BROWSER#${'a'.repeat(64)}`, `BROWSER#${'b'.repeat(64)}`];

  afterEach(() => {
    expectExpiryExpressionsAliased(mockSend.mock.calls);
    mockSend.mockReset();
  });

  test('atomically checks lobby membership revision and bank clearance when starting', async () => {
    const started = startQuickSession('ABCD', initial.game, 0, timing);
    mockSend.mockResolvedValueOnce({});
    await persistQuickStart(ddb, 'games', 'bank', 'ABCD', 3, {
      ...started, bankVersion: 'v1', questionIds: [], historyIds: [`BROWSER#${'a'.repeat(64)}`], repeatedParticipantHistory: false,
    }, 123, 0);
    const writes = mockSend.mock.calls[0][0].input.TransactItems;
    expect(writes).toHaveLength(4);
    expect(writes[0].Update.ConditionExpression).toContain('lobbyRevision = :revision');
    expect(writes[0].Update.ExpressionAttributeValues[':revision']).toBe(3);
    expect(writes[0].Update.UpdateExpression).toContain('quickBankVersion = :bankVersion');
    expect(writes[0].Update.ExpressionAttributeValues[':bankVersion']).toBe('v1');
    expect(writes[1].ConditionCheck.ExpressionAttributeValues[':format']).toBe('topic-index-v1');
    expect(writes[1].ConditionCheck.ExpressionAttributeValues[':version']).toBe('v1');
    expect(writes[2].Put.Item.SK).toBe('EVENT#0000000000000001');
    expect(writes[3].Put.Item.SK).toBe('EVENT#0000000000000002');
    expect(writes[2].Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :nowSeconds',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':nowSeconds': 0 },
    });
    expect(writes[0].Update.ExpressionAttributeValues[':history']).toEqual([`BROWSER#${'a'.repeat(64)}`]);
    expect(JSON.stringify(writes.slice(2))).not.toContain('BROWSER#');
  });

  test('rejects invalid starts and propagates start conflicts', async () => {
    const started = startQuickSession('ABCD', initial.game, 0, timing);
    const prepared = {
      ...started, bankVersion: 'v1', questionIds: [], historyIds: [`BROWSER#${'a'.repeat(64)}`], repeatedParticipantHistory: false,
    };
    await expect(persistQuickStart(ddb, 'games', 'bank', 'ABCD', -1, prepared, 123, 0)).rejects.toThrow('Invalid');
    await expect(persistQuickStart(ddb, 'games', 'bank', 'ABCD', 0, prepared, 123, 123000)).rejects.toThrow('Invalid');
    expect(mockSend).not.toHaveBeenCalled();
    mockSend.mockRejectedValueOnce(new Error('lobby changed'));
    await expect(persistQuickStart(ddb, 'games', 'bank', 'ABCD', 0, prepared, 123, 0)).rejects.toThrow('lobby changed');
  });

  test('atomically writes state and ordered events with a revision precondition', async () => {
    mockSend.mockResolvedValueOnce({});
    await persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 0, result.session, result.events, 123, historyIds, 1);
    const command = mockSend.mock.calls[0][0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    if (!(command instanceof TransactWriteCommand)) throw new Error('Unexpected command');
    const writes = command.input.TransactItems;
    expect(writes).toHaveLength(6);
    expect(writes?.[0].Update?.ConditionExpression).toContain('quickRevision = :previous');
    expect(writes?.[0].Update?.ConditionExpression).toContain('quickSession.eventStreamId = :stream');
    expect(writes?.[0].Update?.ExpressionAttributeValues?.[':stream']).toBe(initial.eventStreamId);
    expect(writes?.[0].Update?.ConditionExpression).toContain('quickHistoryIds = :history');
    expect(writes?.[1].Put?.Item?.SK).toBe('EVENT#0000000000000001');
    expect(writes?.[2].Put?.Item?.SK).toBe('EVENT#0000000000000002');
    expect(writes?.[1].Put?.ConditionExpression).toBe('attribute_not_exists(PK) OR #ttl <= :nowSeconds');
    expect(writes?.slice(3).map(item => item.Update?.Key?.SK)).toEqual([
      'GLOBAL', `USER#${historyIds[0]}`, `USER#${historyIds[1]}`,
    ]);
    expect(writes?.[3].Update).toMatchObject({
      TableName: 'bank', Key: { PK: `QUESTION#${board[0].questions[0].id}`, SK: 'GLOBAL' },
      ConditionExpression: 'attribute_not_exists(lastUsedAt) OR lastUsedAt <= :now',
      ExpressionAttributeValues: { ':now': 1 },
    });
    expect(writes?.[4].Update).toMatchObject({
      UpdateExpression: 'SET lastUsedAt = :now, #ttl = :expires',
      ExpressionAttributeValues: { ':now': 1, ':expires': 90 * 24 * 60 * 60 },
    });
  });

  test('propagates failed writes and rejects inconsistent transitions', async () => {
    mockSend.mockRejectedValueOnce(new Error('conflict'));
    await expect(persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 0, result.session, result.events, 123, historyIds, 1)).rejects.toThrow('conflict');
    await expect(persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 1, result.session, result.events, 123, historyIds, 1)).rejects.toThrow('Invalid');
    const wrongStream = { ...result.session, eventStreamId: 'other-stream' };
    await expect(persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 0, wrongStream, result.events, 123, historyIds, 1))
      .rejects.toThrow('Invalid quick game events');
  });

  test('does not write usage on later transitions and rejects forged or stale exposures', async () => {
    const buzz = transitionQuickSession('ABCD', result.session, { type: 'buzz', playerId: 'one' }, 2, timing, () => 0);
    mockSend.mockResolvedValueOnce({});
    await persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 1, buzz.session, buzz.events, 123, historyIds, 2);
    expect(mockSend.mock.calls[0][0].input.TransactItems).toHaveLength(2);
    await expect(persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 0, result.session, result.events, 123, historyIds, 2))
      .rejects.toThrow('does not match');
    await expect(persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 0, result.session, result.events, 123, [historyIds[0], historyIds[0]], 1))
      .rejects.toThrow('Invalid');
  });

  test('saved-board clue presentation writes session events but never question-bank exposure records', async () => {
    const saved = { ...initial, questionSource: 'set' as const };
    const selected = transitionQuickSession('ABCD', saved, { type: 'select', playerId: 'one', categorySlug: 'c0', value: 100 }, 1, timing, () => 0);
    mockSend.mockResolvedValueOnce({});
    await persistQuickTransition(ddb, 'games', 'bank', 'ABCD', 0, selected.session, selected.events, 123, historyIds, 1);
    const writes = mockSend.mock.calls[0][0].input.TransactItems;
    expect(writes).toHaveLength(3);
    expect(writes.every((write: { Put?: { TableName: string }; Update?: { TableName: string } }) =>
      (write.Put ?? write.Update)?.TableName === 'games')).toBe(true);
    expect(writes[0].Update.ExpressionAttributeValues[':session'].questionSource).toBe('set');
  });
});
