import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { connectQuickDisplay, connectQuickLobbyPlayer, disconnectQuickDisplay, disconnectQuickLobbyPlayer, lookupQuickConnection } from '../lambda/game/quick-connections';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';
import { expectExpiryExpressionsAliased } from './quick-expression-check';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick lobby connection bindings', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const capability = newRoomCapability();
  const playerKey = `PLAYER#${capabilityDigest(capability)}`;
  const player = { playerId: 'p1', ttl: 5000 };
  beforeEach(() => mockSend.mockReset());
  afterEach(() => expectExpiryExpressionsAliased(mockSend.mock.calls));

  test('binds an authorized player and advances membership revision atomically', async () => {
    mockSend.mockResolvedValueOnce({ Item: player }).mockResolvedValueOnce({});
    await connectQuickLobbyPlayer(db, 'games', 'ABCD', capability, 'conn1', 1000000);
    const get = mockSend.mock.calls[0][0] as GetCommand;
    expect(get.input.Key?.SK).toBe(playerKey);
    const transaction = mockSend.mock.calls[1][0] as TransactWriteCommand;
    expect(transaction.input.TransactItems).toHaveLength(4);
    expect(transaction.input.TransactItems?.[0].Update?.UpdateExpression).toContain('lobbyRevision');
    expect(JSON.stringify(transaction.input)).not.toContain(capability);
  });

  test('rejects an unknown or expired player before writing', async () => {
    mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({ Item: { ...player, ttl: 1000 } });
    await expect(connectQuickLobbyPlayer(db, 'games', 'ABCD', capability, 'conn', 1000000)).rejects.toThrow('authorization');
    await expect(connectQuickLobbyPlayer(db, 'games', 'ABCD', capability, 'conn', 1000000)).rejects.toThrow('authorization');
    expect(mockSend.mock.calls.every(([command]) => command instanceof GetCommand)).toBe(true);
  });

  test('reconnection is conditional on the previous binding', async () => {
    mockSend.mockResolvedValueOnce({ Item: { ...player, connectionId: 'old' } }).mockResolvedValueOnce({});
    await connectQuickLobbyPlayer(db, 'games', 'ABCD', capability, 'new', 1000000);
    const transaction = mockSend.mock.calls[1][0] as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[1].Update?.ExpressionAttributeValues?.[':prior']).toBe('old');
  });

  test('disconnect increments revision and removes only its current binding', async () => {
    mockSend.mockResolvedValueOnce({ Item: { playerKey, ttl: 5000 } })
      .mockResolvedValueOnce({ Item: { ...player, connectionId: 'conn1' } }).mockResolvedValueOnce({});
    await disconnectQuickLobbyPlayer(db, 'games', 'ABCD', 'conn1', 1000000);
    const transaction = mockSend.mock.calls[2][0] as TransactWriteCommand;
    expect(transaction.input.TransactItems).toHaveLength(4);
    expect(transaction.input.TransactItems?.[1].Update?.ConditionExpression).toContain('connectionId = :conn');
  });

  test('a stale disconnect cannot remove a newer connection', async () => {
    mockSend.mockResolvedValueOnce({ Item: { playerKey, ttl: 5000 } })
      .mockResolvedValueOnce({ Item: { ...player, connectionId: 'new' } }).mockResolvedValueOnce({});
    await disconnectQuickLobbyPlayer(db, 'games', 'ABCD', 'old', 1000000);
    const transaction = mockSend.mock.calls[2][0] as TransactWriteCommand;
    expect(transaction.input.TransactItems).toHaveLength(3);
    expect(transaction.input.TransactItems?.[0].ConditionCheck?.ConditionExpression).toContain('connectionId <> :conn');
    expect(transaction.input.TransactItems?.[1].Delete?.Key?.SK).toBe('QUICK_CONN#old');
  });

  test('looks up a connection using a strongly consistent primary-key read', async () => {
    mockSend.mockResolvedValueOnce({ Item: { roomCode: 'ABCD', role: 'player', playerKey, ttl: 5000 } });
    expect(await lookupQuickConnection(db, 'games', 'conn1', 1000000)).toEqual({ roomCode: 'ABCD', role: 'player', playerKey, ttl: 5000 });
    const command = mockSend.mock.calls[0][0] as GetCommand;
    expect(command.input).toMatchObject({ Key: { PK: 'QUICK_CONNECTION#conn1', SK: 'META' }, ConsistentRead: true });
  });

  test('authorizes and atomically binds the display without storing its capability', async () => {
    mockSend.mockResolvedValueOnce({ Item: {
      mode: 'quick', status: 'lobby', ttl: 5000, displayCapabilityHash: capabilityDigest(capability),
    } }).mockResolvedValueOnce({});
    await connectQuickDisplay(db, 'games', 'ABCD', capability, 'display', 1000000);
    const transaction = mockSend.mock.calls[1][0] as TransactWriteCommand;
    expect(transaction.input.TransactItems).toHaveLength(3);
    expect(transaction.input.TransactItems?.[0].Update?.ConditionExpression).toContain('displayCapabilityHash = :hash');
    expect(JSON.stringify(transaction.input)).not.toContain(capability);
  });

  test.each([true, false])('display disconnect protects a newer binding (current=%s)', async current => {
    mockSend.mockResolvedValueOnce({ Item: {
      mode: 'quick', status: 'active', ttl: 5000, quickDisplayConnectionId: current ? 'old' : 'new',
    } }).mockResolvedValueOnce({});
    await disconnectQuickDisplay(db, 'games', 'ABCD', 'old', 1000000);
    const writes = (mockSend.mock.calls[1][0] as TransactWriteCommand).input.TransactItems!;
    if (current) expect(writes[0].Update?.ConditionExpression).toContain('quickDisplayConnectionId = :conn');
    else expect(writes[0].ConditionCheck?.ConditionExpression).toContain('quickDisplayConnectionId <> :conn');
    expect(writes[2].Delete?.Key?.PK).toBe('QUICK_CONNECTION#old');
  });
});
