import { APIGatewayProxyEventV2, APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { newRoomCapability } from '../lambda/game/room-capability';

const limit = jest.fn();
const reserve = jest.fn();
const join = jest.fn();
const readSaved = jest.fn();
jest.mock('../lambda/game/saved-board', () => ({
  ...jest.requireActual('../lambda/game/saved-board'), readOwnedSavedBoard: readSaved,
}));
jest.mock('../lambda/game/quick-rate-limit', () => ({ consumeQuickRateLimit: limit }));
jest.mock('../lambda/game/quick-room', () => ({ reserveQuickRoom: reserve }));
jest.mock('../lambda/game/quick-lobby', () => {
  const actual = jest.requireActual('../lambda/game/quick-lobby');
  return { ...actual, joinQuickLobby: join };
});
import { handler } from '../lambda/game/quick-http';
import { NOT_QUICK_ROOM, QuickLobbyError } from '../lambda/game/quick-lobby';
import { SavedBoardError } from '../lambda/game/saved-board';

const capability = newRoomCapability();
function event(routeKey: string, body: unknown): APIGatewayProxyEventV2 {
  return {
    version: '2.0', routeKey, rawPath: '', rawQueryString: '', headers: {}, isBase64Encoded: false,
    body: JSON.stringify(body), pathParameters: { roomCode: 'ABCD' },
    requestContext: {
      accountId: '', apiId: '', domainName: '', domainPrefix: '', requestId: '', routeKey,
      stage: '$default', time: '', timeEpoch: 0,
      http: { method: 'POST', path: '', protocol: 'HTTP/1.1', sourceIp: '192.0.2.1', userAgent: '' },
    },
  };
}

describe('quick room HTTP boundary', () => {
  beforeEach(() => {
    limit.mockReset().mockResolvedValue(true);
    reserve.mockReset().mockResolvedValue({ roomCode: 'ABCD', ttl: 5000 });
    join.mockReset().mockResolvedValue({ id: 'p1', name: 'Ada' });
    readSaved.mockReset();
  });

  test('creates an idempotent room with a caller-provided capability without returning it', async () => {
    const result = await handler(event('POST /quick/rooms', { displayCapability: capability }));
    expect(result).toMatchObject({ statusCode: 201, headers: { 'Cache-Control': 'no-store' } });
    expect(JSON.stringify(result)).not.toContain(capability);
    expect(reserve.mock.calls[0][2]).toBe(capability);
  });

  test('joins a player and does not return credentials or browser identity', async () => {
    const identity = newRoomCapability();
    const result = await handler(event('POST /quick/rooms/{roomCode}/players', {
      playerCapability: capability, browserIdentity: identity, name: 'Ada',
    }));
    expect(result).toMatchObject({ statusCode: 200 });
    expect(JSON.stringify(result)).not.toContain(capability);
    expect(JSON.stringify(result)).not.toContain(identity);
    expect(join.mock.calls[0].slice(2, 6)).toEqual(['ABCD', capability, identity, 'Ada']);
  });

  test('rejects invalid and rate-limited requests without invoking room writes', async () => {
    expect(await handler(event('POST /quick/rooms', { displayCapability: 'invalid' }))).toMatchObject({ statusCode: 400 });
    limit.mockResolvedValueOnce(false);
    expect(await handler(event('POST /quick/rooms', { displayCapability: capability }))).toMatchObject({ statusCode: 429 });
    expect(reserve).not.toHaveBeenCalled();
  });

  test('handles lobby conflicts but surfaces infrastructure errors', async () => {
    const request = event('POST /quick/rooms/{roomCode}/players', {
      playerCapability: capability, browserIdentity: newRoomCapability(), name: 'Ada',
    });
    join.mockRejectedValueOnce(new QuickLobbyError('Quick lobby is full or changed; retry'))
      .mockRejectedValueOnce(new Error('database unavailable'));
    expect(await handler(request)).toMatchObject({ statusCode: 409 });
    await expect(handler(request)).rejects.toThrow('database unavailable');
  });

  test('validates and forwards quick game settings, and marks hosted rooms as not quick', async () => {
    const settings = { buzzSeconds: 20, answerSeconds: 25, stealSeconds: 10, wrongAnswerPenalty: false };
    expect(await handler(event('POST /quick/rooms', { displayCapability: capability, settings })))
      .toMatchObject({ statusCode: 201 });
    expect(reserve.mock.calls[0][5]).toEqual(settings);
    expect(await handler(event('POST /quick/rooms', { displayCapability: capability, settings: { ...settings, stealSeconds: 61 } })))
      .toMatchObject({ statusCode: 400 });
    expect(await handler(event('POST /quick/rooms', { displayCapability: capability, settings: { ...settings, extra: 1 } })))
      .toMatchObject({ statusCode: 400 });
    expect(reserve).toHaveBeenCalledTimes(1);
    join.mockRejectedValueOnce(new QuickLobbyError(NOT_QUICK_ROOM));
    expect(await handler(event('POST /quick/rooms/{roomCode}/players', {
      playerCapability: capability, browserIdentity: newRoomCapability(), name: 'Ada',
    }))).toMatchObject({ statusCode: 404, body: JSON.stringify({ message: NOT_QUICK_ROOM }) });
  });

  test('requires sign-in and an owned complete set, and only snapshots server-side questions', async () => {
    const request = event('POST /sets/{setId}/host-for-me', {
      displayCapability: capability, board: [{ answer: 'forged' }],
    }) as APIGatewayProxyEventV2WithJWTAuthorizer;
    request.pathParameters = { setId: 'my-set' };
    expect(await handler(request)).toMatchObject({ statusCode: 401 });
    expect(readSaved).not.toHaveBeenCalled();
    request.requestContext.authorizer = { principalId: 'owner', integrationLatency: 0, jwt: { claims: { sub: 'owner' }, scopes: [] } };
    readSaved.mockRejectedValueOnce(new SavedBoardError('Set not found.', 404));
    expect(await handler(request)).toMatchObject({ statusCode: 404 });
    expect(reserve).not.toHaveBeenCalled();
    const saved = { source: { setId: 'my-set', title: 'My board', board: [] }, tableName: 'sets', userId: 'owner', categoryRevision: 2 };
    readSaved.mockResolvedValueOnce(saved);
    expect(await handler(request)).toMatchObject({ statusCode: 201 });
    expect(readSaved.mock.calls[0].slice(2)).toEqual(['owner', 'my-set']);
    expect(reserve.mock.calls[0][6]).toBe(saved);
    expect(JSON.stringify(reserve.mock.calls[0].slice(1))).not.toContain('forged');
  });
});
