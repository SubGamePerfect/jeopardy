import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const mockSend = jest.fn();
const lookup = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});
jest.mock('../lambda/game/quick-connections', () => ({ lookupQuickConnection: lookup }));
import { readQuickLobbyView } from '../lambda/game/quick-lobby-view';

describe('quick lobby public view', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const key = `PLAYER#${'a'.repeat(64)}`;
  const room = { mode: 'quick', status: 'lobby', ttl: 5000, lobbyRevision: 1, playerCount: 1, quickDisplayConnectionId: 'display' };
  const player = { SK: key, playerId: 'p1', name: 'Ada', ttl: 5000, connectionId: 'player', historyId: 'private-history' };
  beforeEach(() => {
    mockSend.mockReset();
    lookup.mockReset().mockResolvedValue({ role: 'display', roomCode: 'ABCD', ttl: 5000 });
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: room };
      if (command instanceof QueryCommand) return { Items: [player] };
      throw new Error('Unexpected request');
    });
  });

  test('returns only public membership and a revision', async () => {
    const result = await readQuickLobbyView(db, 'games', 'display', 1000);
    expect(result).toEqual({ roomCode: 'ABCD', role: 'display', revision: 1,
      players: [{ id: 'p1', name: 'Ada', connected: true }] });
    expect(JSON.stringify(result)).not.toContain('private-history');
  });

  test('rejects replaced display or player connections', async () => {
    await expect(readQuickLobbyView(db, 'games', 'old', 1000)).rejects.toThrow('replaced');
    lookup.mockResolvedValueOnce({ role: 'player', roomCode: 'ABCD', playerKey: key, ttl: 5000 });
    await expect(readQuickLobbyView(db, 'games', 'old', 1000)).rejects.toThrow('replaced');
  });

  test('rejects membership changes while reading', async () => {
    mockSend.mockResolvedValueOnce({ Item: room }).mockResolvedValueOnce({ Items: [player] })
      .mockResolvedValueOnce({ Item: { ...room, lobbyRevision: 2 } });
    await expect(readQuickLobbyView(db, 'games', 'display', 1000)).rejects.toThrow('changed');
  });

  test('ignores expired players from an earlier room but rejects unexpired foreign records', async () => {
    mockSend.mockImplementation(async command => command instanceof GetCommand ? { Item: room } :
      { Items: [{ ...player, ttl: 1 }, player] });
    expect((await readQuickLobbyView(db, 'games', 'display', 1000)).players).toHaveLength(1);
    mockSend.mockImplementation(async command => command instanceof GetCommand ? { Item: room } :
      { Items: [{ ...player, ttl: 4000 }, player] });
    await expect(readQuickLobbyView(db, 'games', 'display', 1000)).rejects.toThrow('Invalid');
  });
});
