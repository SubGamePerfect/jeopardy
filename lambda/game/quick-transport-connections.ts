import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  connectQuickDisplay, connectQuickLobbyPlayer, disconnectQuickDisplay, disconnectQuickLobbyPlayer, lookupQuickConnection,
} from './quick-connections';
import { connectQuickPlayer, disconnectQuickPlayer } from './quick-presence';
import { retryQuickConflict } from './quick-retry';
import { QUICK_TIMING } from './quick-timing';

async function roomStatus(ddb: DynamoDBDocumentClient, table: string, roomCode: string, now: number) {
  const result = await ddb.send(new GetCommand({
    TableName: table, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
  }));
  const room = result.Item;
  if (!room || room.mode !== 'quick' || (room.status !== 'lobby' && room.status !== 'active') ||
      !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000)) {
    throw new Error('Quick room is unavailable');
  }
  return room.status;
}

export async function connectQuickTransport(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string,
  role: 'display' | 'player', capability: string, connectionId: string, clock: () => number = Date.now,
): Promise<void> {
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      !['display', 'player'].includes(role)) throw new Error('Invalid quick connection');
  await retryQuickConflict(async () => {
    const now = clock();
    const status = await roomStatus(ddb, gamesTable, roomCode, now);
    if (role === 'display') {
      await connectQuickDisplay(ddb, gamesTable, roomCode, capability, connectionId, now);
    } else if (status === 'lobby') {
      await connectQuickLobbyPlayer(ddb, gamesTable, roomCode, capability, connectionId, now);
    } else {
      await connectQuickPlayer(ddb, gamesTable, bankTable, roomCode, capability, connectionId, QUICK_TIMING, clock);
    }
  });
}

export async function disconnectQuickTransport(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, connectionId: string,
  clock: () => number = Date.now,
): Promise<boolean> {
  return retryQuickConflict(async () => {
    const now = clock();
    const connection = await lookupQuickConnection(ddb, gamesTable, connectionId, now);
    if (!connection) return false;
    if (connection.role === 'display') {
      await disconnectQuickDisplay(ddb, gamesTable, connection.roomCode, connectionId, now);
    } else {
      const status = await roomStatus(ddb, gamesTable, connection.roomCode, now);
      if (status === 'lobby') {
        await disconnectQuickLobbyPlayer(ddb, gamesTable, connection.roomCode, connectionId, now);
      } else {
        await disconnectQuickPlayer(ddb, gamesTable, bankTable, connection.roomCode, connectionId, QUICK_TIMING, clock);
      }
    }
    return true;
  });
}
