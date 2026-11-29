import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { readQuickLobbySnapshot } from '../lambda/game/quick-lobby-snapshot';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick lobby start snapshot', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const capability = newRoomCapability();
  const room = {
    mode: 'quick', status: 'lobby', ttl: 5000, lobbyRevision: 2, playerCount: 2,
    displayCapabilityHash: capabilityDigest(capability),
  };
  const players = [
    { playerId: 'one', name: 'One', historyId: `BROWSER#${'a'.repeat(64)}`, ttl: 5000, connectionId: 'conn1' },
    { playerId: 'two', name: 'Two', historyId: `BROWSER#${'b'.repeat(64)}`, ttl: 5000 },
  ];
  beforeEach(() => mockSend.mockReset());

  test('returns connected participants and a consistently read membership revision', async () => {
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Items: players })
      .mockResolvedValueOnce({ Item: room });
    const result = await readQuickLobbySnapshot(db, 'games', 'ABCD', capability, 1000000);
    expect(result).toEqual({ revision: 2, ttl: 5000, participants: [{
      player: { id: 'one', name: 'One', score: 0, connected: true }, historyId: players[0].historyId,
    }] });
    expect(mockSend.mock.calls.every(([command]) => command.input.ConsistentRead === true)).toBe(true);
  });

  test('rejects unauthorized displays and membership changes during the read', async () => {
    mockSend.mockResolvedValueOnce({ Item: room });
    await expect(readQuickLobbySnapshot(db, 'games', 'ABCD', newRoomCapability(), 1000000))
      .rejects.toThrow('authorization');
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Items: players })
      .mockResolvedValueOnce({ Item: { ...room, lobbyRevision: 3 } });
    await expect(readQuickLobbySnapshot(db, 'games', 'ABCD', capability, 1000000))
      .rejects.toThrow('changed');
  });

  test('rejects invalid connections and a lobby without connected players', async () => {
    mockSend.mockResolvedValue({ Item: room, Items: [{ ...players[0], connectionId: '' }, players[1]] });
    await expect(readQuickLobbySnapshot(db, 'games', 'ABCD', capability, 1000000))
      .rejects.toThrow('Invalid quick lobby connection');
    mockSend.mockResolvedValue({ Item: room, Items: players.map(({ connectionId, ...player }) => player) });
    await expect(readQuickLobbySnapshot(db, 'games', 'ABCD', capability, 1000000))
      .rejects.toThrow('connected player');
  });

  test('ignores expired player records from an earlier incarnation', async () => {
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Items: [{ ttl: 1000 }, ...players] })
      .mockResolvedValueOnce({ Item: room });
    const result = await readQuickLobbySnapshot(db, 'games', 'ABCD', capability, 1000000);
    expect(result.participants).toHaveLength(1);
  });
});
