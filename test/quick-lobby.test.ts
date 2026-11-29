import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { joinQuickLobby } from '../lambda/game/quick-lobby';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';
import { expectExpiryExpressionsAliased } from './quick-expression-check';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick lobby joining', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const capability = newRoomCapability();
  const browser = newRoomCapability();
  const room = { mode: 'quick', status: 'lobby', ttl: 5000 };
  beforeEach(() => mockSend.mockReset());
  afterEach(() => expectExpiryExpressionsAliased(mockSend.mock.calls));

  test('atomically joins a bounded lobby and does not store raw capabilities or history identifiers', async () => {
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const player = await joinQuickLobby(db, 'games', 'ABCD', capability, browser, ' Alice ', 1000000);
    expect(player).toEqual({ id: expect.any(String), name: 'Alice' });
    const command = mockSend.mock.calls[2][0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    const [update, put] = command.input.TransactItems;
    expect(update.Update.ConditionExpression).toContain('playerCount < :maximum');
    expect(update.Update.UpdateExpression).toContain('lobbyRevision = lobbyRevision + :one');
    expect(put.Put.Item).toMatchObject({
      SK: `PLAYER#${capabilityDigest(capability)}`, playerId: player.id,
      historyId: `BROWSER#${capabilityDigest(browser)}`, ttl: room.ttl,
    });
    expect(JSON.stringify(command.input)).not.toContain(capability);
    expect(JSON.stringify(command.input)).not.toContain(browser);
  });

  test('returns an existing join for a matching retry without incrementing count', async () => {
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Item: {
      playerId: 'player-id', name: 'Alice', historyId: `BROWSER#${capabilityDigest(browser)}`, ttl: room.ttl,
    } });
    expect(await joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000))
      .toEqual({ id: 'player-id', name: 'Alice' });
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('rejects invalid identities, expired rooms, and retry mismatches', async () => {
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'bad\nname', 1000000)).rejects.toThrow('Invalid');
    mockSend.mockResolvedValueOnce({ Item: { ...room, ttl: 1000 } });
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000)).rejects.toThrow('unavailable');
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Item: {
      playerId: 'player-id', name: 'Alice', historyId: 'different', ttl: room.ttl,
    } });
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000)).rejects.toThrow('does not match');
  });

  test('resolves a concurrent identical retry and propagates infrastructure errors', async () => {
    const conflict = Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    });
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({}).mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Item: {
        playerId: 'existing', name: 'Alice', historyId: `BROWSER#${capabilityDigest(browser)}`, ttl: room.ttl,
      } });
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000))
      .resolves.toEqual({ id: 'existing', name: 'Alice' });
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('database unavailable'));
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000)).rejects.toThrow('database unavailable');
  });

  test('replays a matching join after start, but never admits a new player', async () => {
    const active = { ...room, status: 'active', quickSession: { game: { players: [{ id: 'existing' }] } } };
    const existing = { playerId: 'existing', name: 'Alice', historyId: `BROWSER#${capabilityDigest(browser)}`, ttl: room.ttl };
    mockSend.mockResolvedValueOnce({ Item: active }).mockResolvedValueOnce({ Item: existing });
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000))
      .resolves.toEqual({ id: 'existing', name: 'Alice' });
    expect(mockSend).toHaveBeenCalledTimes(2);
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce({ Item: active }).mockResolvedValueOnce({});
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000))
      .rejects.toThrow('unavailable');
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce({ Item: active }).mockResolvedValueOnce({ Item: { ...existing, playerId: 'not-in-game' } });
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000))
      .rejects.toThrow('unavailable');
  });

  test('recovers a committed join when the lobby starts during a retry', async () => {
    const active = { ...room, status: 'active', quickSession: { game: { players: [{ id: 'existing' }] } } };
    const conflict = Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    });
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({}).mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ Item: active }).mockResolvedValueOnce({ Item: {
        playerId: 'existing', name: 'Alice', historyId: `BROWSER#${capabilityDigest(browser)}`, ttl: room.ttl,
      } });
    await expect(joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000))
      .resolves.toEqual({ id: 'existing', name: 'Alice' });
  });

  test('replaces a stale player record from an earlier room incarnation', async () => {
    mockSend.mockResolvedValueOnce({ Item: room })
      .mockResolvedValueOnce({ Item: { ttl: 999 } }).mockResolvedValueOnce({});
    await joinQuickLobby(db, 'games', 'ABCD', capability, browser, 'Alice', 1000000);
    expect(mockSend.mock.calls[2][0].input.TransactItems[1].Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :now',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':now': 1000 },
    });
  });
});
