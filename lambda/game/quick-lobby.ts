import { randomUUID } from 'crypto';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { capabilityDigest } from './room-capability';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ROOM_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
const MAX_PLAYERS = 10;
/** Lets the shared Join Game screen fall back to the hosted-game flow. */
export const NOT_QUICK_ROOM = 'Room is not a quick game';

export interface LobbyPlayer {
  id: string;
  name: string;
}

export class QuickLobbyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuickLobbyError';
  }
}

export async function joinQuickLobby(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  roomCode: string,
  playerCapability: string,
  browserIdentity: string,
  name: string,
  now: number,
): Promise<LobbyPlayer> {
  if (!tableName || !ROOM_CODE.test(roomCode) || !TOKEN.test(playerCapability) ||
      !TOKEN.test(browserIdentity) || typeof name !== 'string' ||
      !name.trim() || name.trim().length > 32 || /[\u0000-\u001f\u007f]/u.test(name) ||
      !Number.isSafeInteger(now) || now < 0) {
    throw new QuickLobbyError('Invalid player or room information');
  }
  const displayName = name.trim();
  const roomKey = { PK: `ROOM#${roomCode}`, SK: 'META' };
  const playerKey = { PK: roomKey.PK, SK: `PLAYER#${capabilityDigest(playerCapability)}` };
  const historyId = `BROWSER#${capabilityDigest(browserIdentity)}`;
  const seconds = Math.floor(now / 1000);
  const loadRoom = async () => {
    const result = await ddb.send(new GetCommand({ TableName: tableName, Key: roomKey, ConsistentRead: true }));
    const room = result.Item;
    if (!room || room.mode !== 'quick') throw new QuickLobbyError(NOT_QUICK_ROOM);
    if (!['lobby', 'active'].includes(room.status) ||
        !Number.isSafeInteger(room.ttl) || room.ttl <= seconds) {
      throw new QuickLobbyError('Quick lobby is unavailable');
    }
    return room;
  };
  const getExisting = async (roomTtl: unknown, status: unknown, players: unknown): Promise<LobbyPlayer | undefined> => {
    const result = await ddb.send(new GetCommand({ TableName: tableName, Key: playerKey, ConsistentRead: true }));
    if (!result.Item || result.Item.ttl !== roomTtl) return undefined;
    if (result.Item.historyId !== historyId || result.Item.name !== displayName ||
        typeof result.Item.playerId !== 'string' || !result.Item.playerId) {
      throw new QuickLobbyError('Player retry does not match the existing join');
    }
    if (status === 'active' &&
        (!Array.isArray(players) ||
        !players.some((player: unknown) => typeof player === 'object' && player !== null &&
          'id' in player && player.id === result.Item?.playerId))) {
      throw new QuickLobbyError('Quick game is unavailable');
    }
    return { id: result.Item.playerId, name: result.Item.name };
  };
  const room = await loadRoom();
  const existing = await getExisting(room.ttl, room.status, room.quickSession?.game?.players);
  if (existing) return existing;
  if (room.status !== 'lobby') throw new QuickLobbyError('Quick lobby is unavailable');
  const playerId = randomUUID();
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        { Update: {
          TableName: tableName,
          Key: roomKey,
          UpdateExpression: 'SET playerCount = playerCount + :one, lobbyRevision = lobbyRevision + :one',
          ConditionExpression: '#mode = :mode AND #status = :lobby AND #ttl = :ttl AND #ttl > :now AND playerCount < :maximum',
          ExpressionAttributeNames: { '#ttl': 'ttl', '#mode': 'mode', '#status': 'status' },
          ExpressionAttributeValues: {
            ':one': 1, ':mode': 'quick', ':lobby': 'lobby',
            ':ttl': room.ttl, ':now': seconds, ':maximum': MAX_PLAYERS,
          },
        } },
        { Put: {
          TableName: tableName,
          Item: { ...playerKey, playerId, name: displayName, historyId, ttl: room.ttl },
          ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :now',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':now': seconds },
        } },
      ],
    }));
    return { id: playerId, name: displayName };
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') throw error;
    const reasons = 'CancellationReasons' in error ? error.CancellationReasons : undefined;
    if (!Array.isArray(reasons) || !reasons.some(reason => reason?.Code === 'ConditionalCheckFailed') ||
        reasons.some(reason => reason?.Code && !['None', 'ConditionalCheckFailed'].includes(reason.Code))) {
      throw error;
    }
    const updatedRoom = await loadRoom();
    const retry = await getExisting(updatedRoom.ttl, updatedRoom.status, updatedRoom.quickSession?.game?.players);
    if (retry) return retry;
    throw new QuickLobbyError('Quick lobby is full or changed; retry');
  }
}
