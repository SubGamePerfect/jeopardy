import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const mockSend = jest.fn();
const lookup = jest.fn();
const lobby = jest.fn();
const sync = jest.fn();
const start = jest.fn();
const applyAction = jest.fn();
const publicState = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});
jest.mock('../lambda/game/quick-connections', () => ({ lookupQuickConnection: lookup }));
jest.mock('../lambda/game/quick-lobby-view', () => ({ readQuickLobbyView: lobby }));
jest.mock('../lambda/game/quick-sync', () => ({ readQuickGameState: sync }));
jest.mock('../lambda/game/quick-start', () => ({ startQuickLobby: start }));
jest.mock('../lambda/game/quick-actions', () => ({ applyQuickPlayerAction: applyAction }));
jest.mock('../lambda/game/quick-game', () => ({ quickGamePublicState: publicState }));
import { handleQuickTransportMessage } from '../lambda/game/quick-transport-message';

describe('quick transport messages', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const send = (body: object) => handleQuickTransportMessage(db, 'games', 'bank', 'conn', JSON.stringify(body), () => 1000);
  beforeEach(() => {
    jest.clearAllMocks();
    lookup.mockResolvedValue({ role: 'player', roomCode: 'ABCD', playerKey: `PLAYER#${'a'.repeat(64)}`, ttl: 5000 });
    mockSend.mockResolvedValue({ Item: { status: 'lobby' } });
  });

  test('syncs public lobby and game state using the socket identity', async () => {
    lobby.mockResolvedValue({ players: [] });
    expect(await send({ action: 'QUICK_SYNC', afterSequence: 0 }))
      .toEqual({ action: 'QUICK_LOBBY', payload: { players: [] } });
    mockSend.mockResolvedValue({ Item: { status: 'active' } });
    sync.mockResolvedValue({ state: { phase: 'buzzing' }, events: [], nextSequence: 2 });
    const result = await send({ action: 'QUICK_SYNC', afterSequence: 2 });
    expect(result.action).toBe('QUICK_STATE');
    expect(sync.mock.calls[0][3]).toEqual({ role: 'connection', connectionId: 'conn' });
    expect(sync.mock.calls[0][4]).toBe(2);
  });

  test('only the current display may start and private state is never returned', async () => {
    await expect(send({ action: 'QUICK_START', capability: 'cap' })).rejects.toThrow('Display authorization');
    lookup.mockResolvedValue({ role: 'display', roomCode: 'ABCD', ttl: 5000 });
    start.mockResolvedValue({ session: { game: { secret: 'private answer' }, revision: 0, deadline: 1500 },
      repeatedParticipantHistory: false });
    publicState.mockReturnValue({ phase: 'choosing' });
    const result = await send({ action: 'QUICK_START', capability: 'cap' });
    expect(result).toEqual({ action: 'QUICK_STARTED', payload: {
      state: { phase: 'choosing' }, revision: 0, deadline: 1500, repeatedParticipantHistory: false,
    } });
    expect(JSON.stringify(result)).not.toContain('private answer');
    expect(start.mock.calls[0][9]).toBe('conn');
  });

  test('routes only validated player actions and returns a revision without private events', async () => {
    applyAction.mockResolvedValue({ revision: 3, events: [{ answer: 'secret' }] });
    expect(await send({ action: 'QUICK_SELECT', categorySlug: 'c0', value: 100 }))
      .toEqual({ action: 'QUICK_ACTION_APPLIED', payload: { revision: 3 } });
    expect(applyAction.mock.calls[0][5]).toEqual({ type: 'select', categorySlug: 'c0', value: 100 });
    await expect(send({ action: 'QUICK_SELECT', categorySlug: 'c0', value: 50 })).rejects.toThrow('Invalid');
    lookup.mockResolvedValue({ role: 'display', roomCode: 'ABCD', ttl: 5000 });
    await expect(send({ action: 'QUICK_BUZZ' })).rejects.toThrow('Player authorization');
  });
});
