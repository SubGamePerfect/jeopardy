import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const mockSend = jest.fn();
const lobbyConnect = jest.fn();
const lobbyDisconnect = jest.fn();
const displayConnect = jest.fn();
const displayDisconnect = jest.fn();
const lookup = jest.fn();
const activeConnect = jest.fn();
const activeDisconnect = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});
jest.mock('../lambda/game/quick-connections', () => ({
  connectQuickDisplay: displayConnect, disconnectQuickDisplay: displayDisconnect,
  connectQuickLobbyPlayer: lobbyConnect, disconnectQuickLobbyPlayer: lobbyDisconnect, lookupQuickConnection: lookup,
}));
jest.mock('../lambda/game/quick-presence', () => ({ connectQuickPlayer: activeConnect, disconnectQuickPlayer: activeDisconnect }));
import { connectQuickTransport, disconnectQuickTransport } from '../lambda/game/quick-transport-connections';

describe('quick transport connection dispatch', () => {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const lobby = { mode: 'quick', status: 'lobby', ttl: 5000 };
  beforeEach(() => {
    jest.clearAllMocks();
    mockSend.mockResolvedValue({ Item: lobby });
    lookup.mockResolvedValue({ roomCode: 'ABCD', role: 'player', playerKey: `PLAYER#${'a'.repeat(64)}`, ttl: 5000 });
  });

  test('dispatches display and player connections by server-side state', async () => {
    await connectQuickTransport(ddb, 'games', 'bank', 'ABCD', 'display', 'cap', 'conn', () => 1000);
    await connectQuickTransport(ddb, 'games', 'bank', 'ABCD', 'player', 'cap', 'conn', () => 1000);
    expect(displayConnect).toHaveBeenCalledTimes(1);
    expect(lobbyConnect).toHaveBeenCalledTimes(1);
    mockSend.mockResolvedValue({ Item: { ...lobby, status: 'active' } });
    await connectQuickTransport(ddb, 'games', 'bank', 'ABCD', 'player', 'cap', 'conn', () => 1000);
    expect(activeConnect).toHaveBeenCalledTimes(1);
  });

  test('rechecks room phase if lobby binding races game start', async () => {
    lobbyConnect.mockRejectedValueOnce(Object.assign(new Error('race'), {
      name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
    }));
    mockSend.mockResolvedValueOnce({ Item: lobby }).mockResolvedValueOnce({ Item: { ...lobby, status: 'active' } });
    await connectQuickTransport(ddb, 'games', 'bank', 'ABCD', 'player', 'cap', 'conn', () => 1000);
    expect(lobbyConnect).toHaveBeenCalledTimes(1);
    expect(activeConnect).toHaveBeenCalledTimes(1);
  });

  test('uses the consistent connection lookup for display and player disconnects', async () => {
    expect(await disconnectQuickTransport(ddb, 'games', 'bank', 'conn', () => 1000)).toBe(true);
    expect(lobbyDisconnect).toHaveBeenCalledTimes(1);
    lookup.mockResolvedValueOnce({ roomCode: 'ABCD', role: 'display', ttl: 5000 });
    expect(await disconnectQuickTransport(ddb, 'games', 'bank', 'display', () => 1000)).toBe(true);
    expect(displayDisconnect).toHaveBeenCalledTimes(1);
    lookup.mockResolvedValueOnce(null);
    expect(await disconnectQuickTransport(ddb, 'games', 'bank', 'missing', () => 1000)).toBe(false);
  });
});
