import { APIGatewayProxyEventV2, APIGatewayProxyResultV2, DynamoDBStreamEvent } from 'aws-lambda';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { QuickGame } from '../game/quick-game';
import { verifyRoomCapability } from '../game/room-capability';
import { jevFromEnvironment } from '../question-bank/jev';
import { AudioStore } from './audio-store';
import { clueKey, CueSheet, revealLine } from './cue-sheet';
import { elevenLabsFromEnvironment } from './elevenlabs';
import { CALLOUT_VOICE, hostPersona } from './hosts';
import { addUsage, HostDeps, monthlyUsage, prepareHost } from './prepare';
import { DEFAULT_SCRIPT_MODEL, writeScript } from './script';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const table = process.env.GAMES_TABLE!;
const bedrock = new BedrockRuntimeClient({});
const scriptModel = process.env.HOST_SCRIPT_MODEL_ID || DEFAULT_SCRIPT_MODEL;
const code = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
const token = /^[A-Za-z0-9_-]{43}$/;

let deps: HostDeps | undefined;
function hostDeps(): HostDeps {
  if (deps) return deps;
  const tts = elevenLabsFromEnvironment();
  if (!tts || !process.env.HOST_AUDIO_BUCKET) throw new Error('Host voice is not configured');
  const store = new AudioStore(new S3Client({}), process.env.HOST_AUDIO_BUCKET, tts);
  deps = {
    ddb, table,
    render: (persona, text, label) => store.render(persona, text, label),
    writeScript: (persona, categories, clues) => writeScript(bedrock, scriptModel, persona, categories, clues),
    jev: jevFromEnvironment(),
    monthlyCharacterLimit: Number(process.env.HOST_MONTHLY_CHARACTER_LIMIT) || 75_000,
    now: Date.now,
  };
  return deps;
}

/** Runs once per game start (stream filter: a quick room going from lobby to active). */
export const prepareHandler = async (event: DynamoDBStreamEvent): Promise<void> => {
  for (const record of event.Records) {
    const pk = record.dynamodb?.Keys?.PK?.S;
    if (!pk || !/^ROOM#[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(pk)) continue;
    await prepareHost(hostDeps(), pk.slice(5));
  }
};

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const respond = (statusCode: number, body: object): APIGatewayProxyResultV2 => ({ statusCode, headers, body: JSON.stringify(body) });

/** The public part of a cue sheet: URLs and timings only, never answer text. */
function publicSheet(item: Record<string, unknown>): Omit<CueSheet, 'characters'> & { calloutRate: number } {
  const { host, streamId, status, recorded, library, gendered, intro, names, callouts, clues, puns, reveals } = item as unknown as CueSheet;
  return {
    host, streamId, status, ...(recorded ? { recorded } : {}), library, ...(gendered ? { gendered } : {}), ...(intro ? { intro } : {}), names,
    callouts: callouts ?? {}, calloutRate: CALLOUT_VOICE.playbackRate, clues, puns, reveals,
  };
}

export const httpHandler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const operation = event.routeKey === 'POST /quick/rooms/{roomCode}/host' ? 'sheet' :
    event.routeKey === 'POST /quick/rooms/{roomCode}/host/reveal' ? 'reveal' : null;
  if (!operation) return respond(404, { message: 'Route not found' });
  const roomCode = event.pathParameters?.roomCode;
  if (!roomCode || !code.test(roomCode) || !event.body || event.isBase64Encoded || event.body.length > 1024) {
    return respond(400, { message: 'Invalid request' });
  }
  let body: { displayCapability?: unknown; categorySlug?: unknown; value?: unknown };
  try {
    body = JSON.parse(event.body);
  } catch {
    return respond(400, { message: 'Invalid request' });
  }
  if (typeof body?.displayCapability !== 'string' || !token.test(body.displayCapability)) {
    return respond(400, { message: 'Invalid display capability' });
  }
  const [room, sheet] = await Promise.all(['META', 'HOST'].map(sk => ddb.send(new GetCommand({
    TableName: table, Key: { PK: `ROOM#${roomCode}`, SK: sk }, ConsistentRead: true,
  })).then(result => result.Item)));
  if (!room || room.mode !== 'quick' || !verifyRoomCapability(body.displayCapability, room.displayCapabilityHash)) {
    return respond(403, { message: 'Display authorization required' });
  }
  const streamId = room.quickSession?.eventStreamId;
  if (!sheet || sheet.streamId !== streamId) return respond(404, { message: 'Host is not ready' });
  if (operation === 'sheet') return respond(200, { sheet: publicSheet(sheet) });

  if (typeof body.categorySlug !== 'string' || body.categorySlug.length > 100 || typeof body.value !== 'number') {
    return respond(400, { message: 'Invalid clue' });
  }
  const key = clueKey(body.categorySlug, body.value);
  if (sheet.reveals?.[key]) return respond(200, { cue: sheet.reveals[key] });
  const game = room.quickSession.game as QuickGame;
  const category = game.board.find(item => item.slug === body.categorySlug);
  const question = category?.questions.find(item => item.value === body.value);
  const active = game.active?.categorySlug === body.categorySlug && game.active?.value === body.value;
  // Only a resolved clue's answer may be spoken, so the reveal route can never spoil a live clue.
  if (!question || active || !game.usedQuestionIds.includes(question.id)) return respond(409, { message: 'Clue is not resolved' });
  // A player-written answer is only spoken once it has passed the host's speech screen (see prepareHost).
  if (room.quickSession.questionSource === 'set' &&
      !(Array.isArray(sheet.speakableReveals) && sheet.speakableReveals.includes(question.id))) {
    return respond(404, { message: 'Reveal unavailable' });
  }
  const persona = hostPersona(sheet.host);
  if (!persona) return respond(404, { message: 'Host is not ready' });
  const host = hostDeps();
  const text = revealLine(question.answer, question.id);
  if (await monthlyUsage(host) + text.length > host.monthlyCharacterLimit) return respond(429, { message: 'Host voice budget reached' });
  const line = await host.render(persona, text, `${roomCode}:reveal`);
  const cue = { url: line.url, ms: line.durationMs };
  await addUsage(host, line.characters);
  await ddb.send(new UpdateCommand({
    TableName: table, Key: { PK: `ROOM#${roomCode}`, SK: 'HOST' },
    UpdateExpression: 'SET reveals.#q = :cue', ConditionExpression: 'streamId = :streamId',
    ExpressionAttributeNames: { '#q': key }, ExpressionAttributeValues: { ':cue': cue, ':streamId': streamId },
  })).catch(error => {
    if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
  });
  return respond(200, { cue });
};
