import { randomInt } from 'crypto';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { capabilityDigest, verifyRoomCapability } from './room-capability';
import { QuickSettings } from './quick-settings';
import { OwnedSavedBoard, SavedBoardError } from './saved-board';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_LIFETIME_SECONDS = 24 * 60 * 60;

function randomRoomCode(): string {
  let code = '';
  for (let i = 0; i < 4; i++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
  return code;
}

export async function reserveQuickRoom(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  displayCapability: string,
  now: number,
  codeGenerator: () => string = randomRoomCode,
  settings?: QuickSettings,
  saved?: OwnedSavedBoard,
): Promise<{ roomCode: string; ttl: number }> {
  if (!tableName || !/^[A-Za-z0-9_-]{43}$/.test(displayCapability) ||
      !Number.isSafeInteger(now) || now < 0) {
    throw new Error('Invalid quick room request');
  }
  const digest = capabilityDigest(displayCapability);
  const requestKey = { PK: `QUICK_REQUEST#${digest}`, SK: 'META' };
  const nowSeconds = Math.floor(now / 1000);
  const ttl = nowSeconds + ROOM_LIFETIME_SECONDS;
  const existingRoom = async (): Promise<{ roomCode: string; ttl: number } | undefined> => {
    const request = await ddb.send(new GetCommand({ TableName: tableName, Key: requestKey, ConsistentRead: true }));
    if (!request.Item) return undefined;
    const { roomCode, ttl: existingTtl } = request.Item;
    if (typeof roomCode !== 'string' || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
        !Number.isSafeInteger(existingTtl) || existingTtl <= nowSeconds) {
      throw new Error('Quick room request has expired or is invalid');
    }
    const room = await ddb.send(new GetCommand({
      TableName: tableName, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
    }));
    if (!room.Item || room.Item.mode !== 'quick' || room.Item.ttl !== existingTtl ||
        !verifyRoomCapability(displayCapability, room.Item.displayCapabilityHash)) {
      throw new Error('Quick room request does not match an active reservation');
    }
    if (room.Item.quickSetId !== saved?.source.setId) {
      throw new SavedBoardError('This room request belongs to a different board.', 409);
    }
    return { roomCode, ttl: existingTtl };
  };
  const prior = await existingRoom();
  if (prior) return prior;
  for (let attempt = 0; attempt < 10; attempt++) {
    const roomCode = codeGenerator();
    if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode)) throw new Error('Invalid generated room code');
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Put: {
            TableName: tableName,
            Item: {
              PK: `ROOM#${roomCode}`, SK: 'META', roomCode, mode: 'quick', status: 'lobby',
              displayCapabilityHash: digest, lobbyRevision: 0, playerCount: 0, ttl,
              ...(settings ? { quickSettings: settings } : {}),
              ...(saved ? { quickSetId: saved.source.setId, quickBoardTitle: saved.source.title, quickBoard: saved.source.board } : {}),
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          } },
          { Put: {
            TableName: tableName, Item: { ...requestKey, roomCode, ttl },
            ConditionExpression: 'attribute_not_exists(PK)',
          } },
          ...(saved ? [{ ConditionCheck: {
            TableName: saved.tableName,
            Key: { PK: `USER#${saved.userId}`, SK: `SET#${saved.source.setId}` },
            ConditionExpression: 'attribute_exists(PK) AND ' +
              (saved.categoryRevision === undefined ? 'attribute_not_exists(categoryRevision)' : 'categoryRevision = :revision'),
            ...(saved.categoryRevision === undefined ? {} : {
              ExpressionAttributeValues: { ':revision': saved.categoryRevision },
            }),
          } }] : []),
        ],
      }));
      return { roomCode, ttl };
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') throw error;
      const request = await existingRoom();
      if (request) return request;
      const reasons = 'CancellationReasons' in error ? error.CancellationReasons : undefined;
      if (saved && Array.isArray(reasons) && reasons[2]?.Code === 'ConditionalCheckFailed') {
        throw new SavedBoardError('The set changed. Refresh and try again.', 409);
      }
      if (!Array.isArray(reasons) || reasons[0]?.Code !== 'ConditionalCheckFailed' ||
          (reasons[1]?.Code !== undefined && reasons[1].Code !== 'None')) {
        throw error;
      }
    }
  }
  throw new Error('Could not reserve a quick room code');
}
