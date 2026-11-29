import { createHash } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { startQuickGame, QuickCategory } from '../lambda/game/quick-game';
import { connectQuickPlayer, disconnectQuickPlayer } from '../lambda/game/quick-presence';
import { newQuickSession, transitionQuickSession } from '../lambda/game/quick-session';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('active quick-game connection presence', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const capability = newRoomCapability();
  const playerKey = `PLAYER#${capabilityDigest(capability)}`;
  const historyIds = [`BROWSER#${'a'.repeat(64)}`];
  const timing = { chooseMs: 100, buzzMs: 200, answerMs: 300 };
  const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
    name: `Category ${i}`, slug: `c${i}`,
    questions: QUESTION_VALUES.map(value => ({
      id: createHash('sha256').update(`${i}-${value}`).digest('hex'),
      value, clue: `clue ${i}-${value}`, answer: `secret ${i}-${value}`, aliases: [],
    })),
  }));
  const session = newQuickSession(startQuickGame(board, [
    { id: 'one', name: 'One', score: 0, connected: true },
    { id: 'two', name: 'Two', score: 0, connected: true },
  ], () => 0), 1000, timing);
  const room = {
    mode: 'quick', status: 'active', ttl: 5000, quickRevision: session.revision,
    quickSession: session, quickHistoryIds: historyIds,
  };
  const player = { playerId: 'one', connectionId: 'old', ttl: 5000 };
  beforeEach(() => mockSend.mockReset());

  test('reconnect writes binding, state and events in one revision-checked transaction', async () => {
    mockSend.mockResolvedValueOnce({ Item: player }).mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({});
    const result = await connectQuickPlayer(db, 'games', 'bank', 'ABCD', capability, 'new', timing, () => 1050, () => 0);
    expect(result.revision).toBe(1);
    expect(result.deadline).toBe(1100);
    expect(JSON.stringify(result)).not.toContain('secret');
    const transaction = mockSend.mock.calls[2][0] as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[0].Update?.ConditionExpression).toContain('quickRevision = :previous');
    expect(transaction.input.TransactItems?.[1].Update?.ExpressionAttributeValues?.[':prior']).toBe('old');
    expect(transaction.input.TransactItems?.[2].Put?.Item?.SK).toBe('QUICK_CONN#new');
    expect(JSON.stringify(transaction.input)).not.toContain(capability);
  });

  test('disconnect after deadline commits expiry, exposure and presence together', async () => {
    mockSend.mockResolvedValueOnce({ Item: { playerKey, ttl: 5000 } })
      .mockResolvedValueOnce({ Item: player }).mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({});
    const result = await disconnectQuickPlayer(db, 'games', 'bank', 'ABCD', 'old', timing, () => 1100, () => 0);
    expect(result.status).toBe('disconnected');
    if (result.status !== 'disconnected') throw new Error('Unexpected status');
    expect(result.state.players[0].connected).toBe(false);
    expect(result.events.map(event => event.type)).toEqual(['clue_selected', 'clue_presented']);
    const writes = (mockSend.mock.calls[3][0] as TransactWriteCommand).input.TransactItems!;
    expect(writes.some(item => item.Update?.Key?.SK === `USER#${historyIds[0]}`)).toBe(true);
    expect(writes.some(item => item.Update?.Key?.SK === playerKey && item.Update?.UpdateExpression === 'REMOVE connectionId')).toBe(true);
    expect(writes.some(item => item.Delete?.Key?.SK === 'QUICK_CONN#old')).toBe(true);
  });

  test('disconnect of the buzzing player permits another player to buzz', async () => {
    let active = transitionQuickSession('ABCD', session, {
      type: 'select', playerId: 'one', categorySlug: 'c0', value: 100,
    }, 1001, timing, () => 0).session;
    active = transitionQuickSession('ABCD', active, { type: 'buzz', playerId: 'one' }, 1002, timing, () => 0).session;
    mockSend.mockResolvedValueOnce({ Item: { playerKey, ttl: 5000 } })
      .mockResolvedValueOnce({ Item: player })
      .mockResolvedValueOnce({ Item: { ...room, quickSession: active, quickRevision: active.revision } })
      .mockResolvedValueOnce({});
    const result = await disconnectQuickPlayer(db, 'games', 'bank', 'ABCD', 'old', timing, () => 1003, () => 0);
    expect(result.status).toBe('disconnected');
    if (result.status !== 'disconnected') throw new Error('Unexpected status');
    expect(result.state.phase).toBe('buzzing');
    expect(result.state.players[0].score).toBe(0);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  test('rejects players outside frozen membership and propagates revision conflicts', async () => {
    mockSend.mockResolvedValueOnce({ Item: { ...player, playerId: 'other' } }).mockResolvedValueOnce({ Item: room });
    await expect(connectQuickPlayer(db, 'games', 'bank', 'ABCD', capability, 'new', timing, () => 1050))
      .rejects.toThrow('not part of this game');
    expect(mockSend.mock.calls.every(([command]) => command instanceof GetCommand)).toBe(true);
    mockSend.mockResolvedValueOnce({ Item: player }).mockResolvedValueOnce({ Item: room })
      .mockRejectedValueOnce(new Error('conflict'));
    await expect(connectQuickPlayer(db, 'games', 'bank', 'ABCD', capability, 'new', timing, () => 1050))
      .rejects.toThrow('conflict');
  });

  test('stale disconnect conditionally cleans only its own record', async () => {
    mockSend.mockResolvedValueOnce({ Item: { playerKey, ttl: 5000 } })
      .mockResolvedValueOnce({ Item: { ...player, connectionId: 'new' } }).mockResolvedValueOnce({});
    expect(await disconnectQuickPlayer(db, 'games', 'bank', 'ABCD', 'old', timing)).toEqual({ status: 'superseded' });
    const writes = (mockSend.mock.calls[2][0] as TransactWriteCommand).input.TransactItems!;
    expect(writes[0].ConditionCheck?.ConditionExpression).toContain('connectionId <> :conn');
    expect(writes[1].Delete?.Key?.SK).toBe('QUICK_CONN#old');
  });

  test('a disconnect reloads after a reconnect wins the race', async () => {
    let writes = 0;
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === 'META') return { Item: room };
        if (command.input.Key?.SK === 'QUICK_CONN#old') return { Item: { playerKey, ttl: 5000 } };
        return { Item: { ...player, connectionId: writes ? 'new' : 'old' } };
      }
      writes++;
      if (writes === 1) throw Object.assign(new Error('canceled'), {
        name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      });
      return {};
    });
    await expect(disconnectQuickPlayer(db, 'games', 'bank', 'ABCD', 'old', timing, () => 1050))
      .resolves.toEqual({ status: 'superseded' });
    expect(writes).toBe(2);
    const last = mockSend.mock.calls[mockSend.mock.calls.length - 1][0] as TransactWriteCommand;
    expect(last.input.TransactItems?.[0].ConditionCheck?.ConditionExpression).toContain('connectionId <> :conn');
  });
});
