import { APIGatewayProxyEventV2 } from 'aws-lambda';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';

const send = jest.fn();
const render = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send }) } };
});
jest.mock('../lambda/host/elevenlabs', () => ({ elevenLabsFromEnvironment: () => ({}) }));
jest.mock('../lambda/host/audio-store', () => ({ AudioStore: class { render = render; } }));
process.env.HOST_AUDIO_BUCKET = 'audio';
import { httpHandler } from '../lambda/host/handlers';

const display = newRoomCapability();
const event = (routeKey: string, body: unknown): APIGatewayProxyEventV2 => ({
  routeKey, body: JSON.stringify(body), isBase64Encoded: false, pathParameters: { roomCode: 'ABCD' },
} as unknown as APIGatewayProxyEventV2);

function room(active: { categorySlug: string; value: number } | null, used: string[]) {
  return {
    mode: 'quick', displayCapabilityHash: capabilityDigest(display),
    quickSession: { eventStreamId: 's1', game: {
      board: [{ name: 'History', slug: 'history', questions: [{ id: 'q200', value: 200, clue: 'c', answer: 'Lincoln' }] }],
      active, usedQuestionIds: used,
    } },
  };
}

describe('host HTTP routes', () => {
  const sheet = { host: 'chris', streamId: 's1', status: 'ready', library: {}, names: {}, clues: {}, puns: {}, reveals: {}, characters: 12 };
  function store(meta: object, host: object = sheet) {
    send.mockReset().mockImplementation(async (command: unknown) => {
      if (command instanceof GetCommand) {
        const sk = command.input.Key?.SK;
        return { Item: sk === 'META' ? meta : sk === 'HOST' ? host : { characters: 0 } };
      }
      if (command instanceof UpdateCommand) return {};
      throw new Error('Unexpected request');
    });
    render.mockReset().mockResolvedValue({ url: '/host-audio/c/chris/x.mp3', durationMs: 900, characters: 20 });
  }

  test('serves the cue sheet only to the display, without usage details', async () => {
    store(room(null, []));
    const ok = await httpHandler(event('POST /quick/rooms/{roomCode}/host', { displayCapability: display }));
    expect(ok).toMatchObject({ statusCode: 200 });
    expect(JSON.parse((ok as { body: string }).body).sheet.characters).toBeUndefined();
    const denied = await httpHandler(event('POST /quick/rooms/{roomCode}/host', { displayCapability: newRoomCapability() }));
    expect(denied).toMatchObject({ statusCode: 403 });
  });

  test('never speaks the answer of a clue that is still live', async () => {
    store(room({ categorySlug: 'history', value: 200 }, []));
    const live = await httpHandler(event('POST /quick/rooms/{roomCode}/host/reveal', { displayCapability: display, categorySlug: 'history', value: 200 }));
    expect(live).toMatchObject({ statusCode: 409 });
    expect(render).not.toHaveBeenCalled();

    store(room(null, ['q200']));
    const resolved = await httpHandler(event('POST /quick/rooms/{roomCode}/host/reveal', { displayCapability: display, categorySlug: 'history', value: 200 }));
    expect(resolved).toMatchObject({ statusCode: 200 });
    expect(render.mock.calls[0][1]).toMatch(/\.\.\. Lincoln\.$/);
  });

  test('speaks a player-written answer only after it passed the speech screen', async () => {
    const written = room(null, ['q200']);
    written.quickSession = { ...written.quickSession, questionSource: 'set' } as typeof written.quickSession;
    const reveal = () => httpHandler(event('POST /quick/rooms/{roomCode}/host/reveal', { displayCapability: display, categorySlug: 'history', value: 200 }));
    store(written);
    expect(await reveal()).toMatchObject({ statusCode: 404 });
    store(written, { ...sheet, speakableReveals: ['other'] });
    expect(await reveal()).toMatchObject({ statusCode: 404 });
    expect(render).not.toHaveBeenCalled();
    store(written, { ...sheet, speakableReveals: ['q200'] });
    expect(await reveal()).toMatchObject({ statusCode: 200 });
  });
});
