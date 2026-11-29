import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { lookupQuickConnection } from './quick-connections';

export async function readQuickLobbyView(
  ddb: DynamoDBDocumentClient, table: string, connectionId: string, now: number,
) {
  const connection = await lookupQuickConnection(ddb, table, connectionId, now);
  if (!connection) throw new Error('Quick connection is unavailable');
  const pk = `ROOM#${connection.roomCode}`;
  const roomKey = { PK: pk, SK: 'META' };
  const loadRoom = async () => {
    const result = await ddb.send(new GetCommand({ TableName: table, Key: roomKey, ConsistentRead: true }));
    const room = result.Item;
    if (!room || room.mode !== 'quick' || room.status !== 'lobby' || room.ttl !== connection.ttl ||
        !Number.isSafeInteger(room.lobbyRevision) || !Number.isSafeInteger(room.playerCount)) {
      throw new Error('Quick lobby is unavailable');
    }
    return room;
  };
  const first = await loadRoom();
  if (connection.role === 'display' && first.quickDisplayConnectionId !== connectionId) {
    throw new Error('Display connection was replaced');
  }
  const players: { id: string; name: string; connected: boolean }[] = [];
  let authorized = connection.role === 'display';
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: table, ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': pk, ':prefix': 'PLAYER#' }, ExclusiveStartKey: cursor,
    }));
    for (const player of page.Items ?? []) {
      if (Number.isSafeInteger(player.ttl) && player.ttl <= Math.floor(now / 1000)) continue;
      if (typeof player.playerId !== 'string' || !player.playerId || typeof player.name !== 'string' ||
          !player.name.trim() || player.ttl !== connection.ttl ||
          (player.connectionId !== undefined && (typeof player.connectionId !== 'string' || !player.connectionId))) {
        throw new Error('Invalid quick lobby player');
      }
      if (connection.role === 'player' && player.SK === connection.playerKey && player.connectionId === connectionId) {
        authorized = true;
      }
      players.push({ id: player.playerId, name: player.name, connected: player.connectionId !== undefined });
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  const last = await loadRoom();
  if (first.lobbyRevision !== last.lobbyRevision || first.playerCount !== last.playerCount ||
      players.length !== last.playerCount ||
      (connection.role === 'display' && last.quickDisplayConnectionId !== connectionId)) {
    throw new Error('Quick lobby changed; retry');
  }
  if (!authorized) throw new Error('Player connection was replaced');
  return { roomCode: connection.roomCode, role: connection.role, players, revision: last.lobbyRevision };
}
