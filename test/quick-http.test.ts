import { APIGatewayProxyEventV2 } from 'aws-lambda';
import { newRoomCapability } from '../lambda/game/room-capability';

const limit = jest.fn();
const reserve = jest.fn();
const join = jest.fn();
jest.mock('../lambda/game/quick-rate-limit', () => ({ consumeQuickRateLimit: limit }));
jest.mock('../lambda/game/quick-room', () => ({ reserveQuickRoom: reserve }));
jest.mock('../lambda/game/quick-lobby', () => {
  const actual = jest.requireActual('../lambda/game/quick-lobby');
  return { ...actual, joinQuickLobby: join };
});
import { handler } from '../lambda/game/quick-http';
import { NOT_QUICK_ROOM, QuickLobbyError } from '../lambda/game/quick-lobby';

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
});
