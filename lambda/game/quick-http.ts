import { APIGatewayProxyEventV2, APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { joinQuickLobby, NOT_QUICK_ROOM, QuickLobbyError } from './quick-lobby';
import { parseQuickSettings, QuickSettings } from './quick-settings';
import { consumeQuickRateLimit } from './quick-rate-limit';
import { reserveQuickRoom } from './quick-room';
import { readOwnedSavedBoard, SavedBoardError } from './saved-board';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const gamesTable = process.env.GAMES_TABLE!;
const setsTable = process.env.SETS_TABLE!;
const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const token = /^[A-Za-z0-9_-]{43}$/;
const code = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

function response(statusCode: number, body: object): APIGatewayProxyResultV2 {
  return { statusCode, headers, body: JSON.stringify(body) };
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const operation = event.routeKey === 'POST /quick/rooms' ? 'create' :
    event.routeKey === 'POST /sets/{setId}/host-for-me' ? 'saved' :
    event.routeKey === 'POST /quick/rooms/{roomCode}/players' ? 'join' : null;
  if (!operation) return response(404, { message: 'Route not found' });
  const userId = operation === 'saved'
    ? (event as APIGatewayProxyEventV2WithJWTAuthorizer).requestContext.authorizer?.jwt?.claims?.sub
    : undefined;
  if (operation === 'saved' && (typeof userId !== 'string' || !userId)) {
    return response(401, { message: 'Sign in to host a saved board.' });
  }
  const sourceIp = event.requestContext.http.sourceIp;
  if (!sourceIp) return response(400, { message: 'Source address is required' });
  const now = Date.now();
  if (!await consumeQuickRateLimit(ddb, gamesTable, operation === 'saved' ? 'create' : operation, sourceIp, now)) {
    return response(429, { message: 'Too many requests; try again shortly' });
  }
  if (!event.body || event.isBase64Encoded || Buffer.byteLength(event.body, 'utf8') > 2048) {
    return response(400, { message: 'Invalid request body' });
  }
  let input: unknown;
  try {
    input = JSON.parse(event.body);
  } catch (error) {
    if (error instanceof SyntaxError) return response(400, { message: 'Invalid request body' });
    throw error;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return response(400, { message: 'Invalid request body' });
  const body = input as Record<string, unknown>;
  if (operation === 'create' || operation === 'saved') {
    if (typeof body.displayCapability !== 'string' || !token.test(body.displayCapability)) {
      return response(400, { message: 'Invalid display capability' });
    }
    let settings: QuickSettings | undefined;
    if (body.settings !== undefined) {
      try { settings = parseQuickSettings(body.settings); }
      catch { return response(400, { message: 'Invalid game settings' }); }
    }
    if (operation === 'saved') {
      const setId = event.pathParameters?.setId;
      if (!setId || setId.length > 128 || /[\u0000-\u001f\u007f]/u.test(setId)) {
        return response(400, { message: 'Invalid set identifier.' });
      }
      try {
        const saved = await readOwnedSavedBoard(ddb, setsTable, String(userId), setId);
        return response(201, await reserveQuickRoom(ddb, gamesTable, body.displayCapability, now, undefined, settings, saved));
      } catch (error) {
        if (error instanceof SavedBoardError) return response(error.statusCode, { message: error.message });
        throw error;
      }
    }
    return response(201, await reserveQuickRoom(ddb, gamesTable, body.displayCapability, now, undefined, settings));
  }
  const roomCode = event.pathParameters?.roomCode;
  if (!roomCode || !code.test(roomCode) || typeof body.playerCapability !== 'string' ||
      !token.test(body.playerCapability) || typeof body.browserIdentity !== 'string' ||
      !token.test(body.browserIdentity) || typeof body.name !== 'string' || !body.name.trim() ||
      body.name.trim().length > 32 || /[\u0000-\u001f\u007f]/u.test(body.name)) {
    return response(400, { message: 'Invalid player or room information' });
  }
  try {
    const player = await joinQuickLobby(ddb, gamesTable, roomCode, body.playerCapability, body.browserIdentity, body.name, now);
    return response(200, { player });
  } catch (error) {
    if (error instanceof QuickLobbyError) {
      return response(error.message === NOT_QUICK_ROOM ? 404 : 409, { message: error.message });
    }
    throw error;
  }
};
