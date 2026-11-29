import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { QuickCategory, startQuickGame } from '../lambda/game/quick-game';
import { startQuickSession } from '../lambda/game/quick-session';
import { readQuickGameState } from '../lambda/game/quick-sync';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick game sync', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const display = newRoomCapability();
  const player = newRoomCapability();
  const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
    name: `Category ${i}`, slug: `c${i}`,
    questions: QUESTION_VALUES.map(value => ({
      id: `${i}-${value}`, value, clue: `Clue ${i} ${value}`, answer: `Secret ${i} ${value}`, aliases: [],
    })),
  }));
  const started = startQuickSession('ABCD', startQuickGame(board, [
    { id: 'one', name: 'One', score: 0, connected: true },
  ], () => 0), 1000, { chooseMs: 100, buzzMs: 100, answerMs: 100 });
  const room = {
    mode: 'quick', status: 'active', ttl: 5000, quickRevision: 0, quickSession: started.session,
    displayCapabilityHash: capabilityDigest(display), quickHistoryIds: [`BROWSER#${'a'.repeat(64)}`],
    quickBankVersion: 'private-bank-version',
  };
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return command.input.Key?.SK === 'META'
        ? { Item: room } : { Item: { playerId: 'one', ttl: 5000 } };
      if (command instanceof QueryCommand) return { Items: started.events.map(event => ({ event, ttl: room.ttl })) };
      throw new Error('Unexpected request');
    });
  });

  test('returns only public state and sequenced events to an authorized player', async () => {
    const result = await readQuickGameState(db, 'games', 'ABCD', { role: 'player', capability: player }, 0, 1000);
    expect(result.playerId).toBe('one');
    expect(result.events.map(event => event.sequence)).toEqual([1, 2]);
    expect(result.nextSequence).toBe(2);
    expect(JSON.stringify(result)).not.toContain('Secret');
    expect(JSON.stringify(result)).not.toContain('BROWSER#');
    expect(JSON.stringify(result)).not.toContain('private-bank-version');
    expect(mockSend.mock.calls.every(([command]) => command.input.ConsistentRead)).toBe(true);
  });

  test('does not query events when the cursor is current', async () => {
    const result = await readQuickGameState(db, 'games', 'ABCD', { role: 'display', capability: display }, 2, 1000);
    expect(result.events).toEqual([]);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test('rejects unauthorized users and gaps in event history', async () => {
    await expect(readQuickGameState(db, 'games', 'ABCD', { role: 'display', capability: newRoomCapability() }, 0, 1000))
      .rejects.toThrow('authorization');
    mockSend.mockImplementation(async command => command instanceof GetCommand ? { Item: room } : { Items: [] });
    await expect(readQuickGameState(db, 'games', 'ABCD', { role: 'display', capability: display }, 0, 1000))
      .rejects.toThrow('incomplete');
  });

  test('authorizes sync from the current socket binding, not a replaced connection', async () => {
    const playerKey = `PLAYER#${capabilityDigest(player)}`;
    mockSend.mockImplementation(async command => {
      if (command instanceof QueryCommand) return { Items: started.events.map(event => ({ event, ttl: room.ttl })) };
      if (command.input.Key?.PK === 'ROOM#ABCD' && command.input.Key.SK === 'META') {
        return { Item: { ...room, quickDisplayConnectionId: 'display' } };
      }
      if (command.input.Key?.PK === 'QUICK_CONNECTION#conn') {
        return { Item: { role: 'player', roomCode: 'ABCD', playerKey, ttl: 5000 } };
      }
      if (command.input.Key?.PK === 'QUICK_CONNECTION#display') {
        return { Item: { role: 'display', roomCode: 'ABCD', ttl: 5000 } };
      }
      return { Item: { playerId: 'one', ttl: 5000, connectionId: 'conn' } };
    });
    const result = await readQuickGameState(db, 'games', 'ABCD', { role: 'connection', connectionId: 'conn' }, 0, 1000);
    expect(result.playerId).toBe('one');
    expect(JSON.stringify(result)).not.toContain('Secret');
    expect((await readQuickGameState(db, 'games', 'ABCD', { role: 'connection', connectionId: 'display' }, 2, 1000)).playerId).toBeNull();
    mockSend.mockImplementation(async command => {
      if (command.input.Key?.PK === 'ROOM#ABCD') return { Item: { ...room, quickDisplayConnectionId: 'new' } };
      return { Item: { role: 'display', roomCode: 'ABCD', ttl: 5000 } };
    });
    await expect(readQuickGameState(db, 'games', 'ABCD', { role: 'connection', connectionId: 'display' }, 2, 1000))
      .rejects.toThrow('replaced');
  });

  test('rejects events retained from a previous room incarnation', async () => {
    mockSend.mockImplementation(async command => command instanceof GetCommand
      ? { Item: room } : { Items: started.events.map(event => ({ event, ttl: 999 })) });
    await expect(readQuickGameState(db, 'games', 'ABCD', { role: 'display', capability: display }, 0, 1000))
      .rejects.toThrow('event history');
  });

  test('rejects events from a different event stream even when the room and TTL match', async () => {
    const other = startQuickSession('ABCD', started.session.game, 1000, { chooseMs: 100, buzzMs: 100, answerMs: 100 });
    mockSend.mockImplementation(async command => command instanceof GetCommand
      ? { Item: room } : { Items: other.events.map(event => ({ event, ttl: room.ttl })) });
    await expect(readQuickGameState(db, 'games', 'ABCD', { role: 'display', capability: display }, 0, 1000))
      .rejects.toThrow('event history');
  });
});
