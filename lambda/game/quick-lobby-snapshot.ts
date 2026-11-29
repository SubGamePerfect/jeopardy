import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { QuickParticipant } from './quick-generation';
import { QuickLobbyError } from './quick-lobby';
import { verifyRoomCapability } from './room-capability';

export async function readQuickLobbySnapshot(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  roomCode: string,
  displayCapability: string,
  now: number,
): Promise<{ revision: number; ttl: number; participants: QuickParticipant[] }> {
  if (!tableName || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      !Number.isSafeInteger(now) || now < 0) {
    throw new QuickLobbyError('Invalid quick lobby request');
  }
  const key = { PK: `ROOM#${roomCode}`, SK: 'META' };
  const readRoom = async () => {
    const result = await ddb.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
    const room = result.Item;
    if (!room || room.mode !== 'quick' || room.status !== 'lobby' ||
        !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000) ||
        !Number.isSafeInteger(room.lobbyRevision) || room.lobbyRevision < 0 ||
        !Number.isSafeInteger(room.playerCount) || room.playerCount < 0 || room.playerCount > 10) {
      throw new QuickLobbyError('Quick lobby is unavailable');
    }
    if (!verifyRoomCapability(displayCapability, room.displayCapabilityHash)) {
      throw new QuickLobbyError('Display authorization required');
    }
    return room;
  };
  const first = await readRoom();
  const participants: QuickParticipant[] = [];
  let count = 0;
  let next: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: tableName, ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': key.PK, ':prefix': 'PLAYER#' },
      ExclusiveStartKey: next,
    }));
    for (const player of page.Items ?? []) {
      if (Number.isSafeInteger(player.ttl) && player.ttl <= Math.floor(now / 1000)) continue;
      count++;
      if (typeof player.playerId !== 'string' || !player.playerId ||
          typeof player.name !== 'string' || !player.name.trim() ||
          typeof player.historyId !== 'string' || !/^BROWSER#[a-f0-9]{64}$/.test(player.historyId) ||
          player.ttl !== first.ttl) {
        throw new Error('Invalid quick lobby player record');
      }
      if (player.connectionId !== undefined &&
          (typeof player.connectionId !== 'string' || !player.connectionId || player.connectionId.length > 128)) {
        throw new Error('Invalid quick lobby connection');
      }
      if (player.connectionId !== undefined) {
        participants.push({
          player: { id: player.playerId, name: player.name, score: 0, connected: true },
          historyId: player.historyId,
        });
      }
    }
    next = page.LastEvaluatedKey;
  } while (next);
  const last = await readRoom();
  if (first.lobbyRevision !== last.lobbyRevision || first.playerCount !== last.playerCount ||
      first.ttl !== last.ttl || count !== last.playerCount) {
    throw new QuickLobbyError('Quick lobby changed; retry');
  }
  if (new Set(participants.map(item => item.player.id)).size !== participants.length) {
    throw new QuickLobbyError('Player connections changed; retry');
  }
  if (!participants.length) throw new QuickLobbyError('At least one connected player is required');
  return { revision: last.lobbyRevision, ttl: last.ttl, participants };
}
