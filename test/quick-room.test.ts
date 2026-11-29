import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';
import { reserveQuickRoom } from '../lambda/game/quick-room';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick room reservation', () => {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const capability = newRoomCapability();
  beforeEach(() => mockSend.mockReset());

  test('atomically reserves the room and retry key without storing the capability', async () => {
    mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const result = await reserveQuickRoom(ddb, 'games', capability, 1000000, () => 'ABCD');
    expect(result).toEqual({ roomCode: 'ABCD', ttl: 87400 });
    const transaction = mockSend.mock.calls[1][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems[0].Put.Item).toMatchObject({
      mode: 'quick', status: 'lobby', lobbyRevision: 0, displayCapabilityHash: capabilityDigest(capability),
    });
    expect(transaction.input.TransactItems.every((item: { Put: { ConditionExpression: string } }) =>
      item.Put.ConditionExpression === 'attribute_not_exists(PK)')).toBe(true);
    expect(JSON.stringify(transaction.input)).not.toContain(capability);
  });

  test('returns an existing reservation for a retry only after verifying the room', async () => {
    mockSend.mockResolvedValueOnce({ Item: { roomCode: 'ABCD', ttl: 87400 } })
      .mockResolvedValueOnce({ Item: { mode: 'quick', ttl: 87400, displayCapabilityHash: capabilityDigest(capability) } });
    expect(await reserveQuickRoom(ddb, 'games', capability, 1000000)).toEqual({ roomCode: 'ABCD', ttl: 87400 });
    expect(mockSend.mock.calls.every(([command]) => command instanceof GetCommand)).toBe(true);
  });

  test('retries code collisions and does not mask unrelated transaction failures', async () => {
    const collision = Object.assign(new Error('collision'), {
      name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    });
    mockSend.mockResolvedValueOnce({}).mockRejectedValueOnce(collision).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const codes = ['ABCD', 'EFGH'];
    expect(await reserveQuickRoom(ddb, 'games', capability, 1000000, () => codes.shift()!))
      .toEqual({ roomCode: 'EFGH', ttl: 87400 });
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('throttled'), {
      name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ProvisionedThroughputExceeded' }],
    })).mockResolvedValueOnce({});
    await expect(reserveQuickRoom(ddb, 'games', capability, 1000000, () => 'ABCD')).rejects.toThrow('throttled');
  });
});
