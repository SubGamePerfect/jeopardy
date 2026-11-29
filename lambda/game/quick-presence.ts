import { randomInt } from 'crypto';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { removeSupersededQuickConnection } from './quick-connections';
import { quickGamePublicState } from './quick-game';
import { persistQuickTransition, QuickPresenceBinding } from './quick-persistence';
import { QuickSession, Timing, transitionQuickSession } from './quick-session';
import { retryQuickConflict } from './quick-retry';
import { capabilityDigest } from './room-capability';

function validate(table: string, bank: string, roomCode: string, connectionId: string): void {
  if (!table || !bank || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      typeof connectionId !== 'string' || !connectionId || connectionId.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(connectionId)) throw new Error('Invalid quick game connection');
}

async function updatePresence(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string,
  binding: QuickPresenceBinding, timing: Timing, now: number, random: (upperExclusive: number) => number,
) {
  const result = await ddb.send(new GetCommand({
    TableName: gamesTable, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
  }));
  const room = result.Item;
  if (!Number.isSafeInteger(now) || now < 0 || !room || room.mode !== 'quick' || room.status !== 'active' ||
      !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000) ||
      !Number.isSafeInteger(room.quickRevision) || !Array.isArray(room.quickHistoryIds) ||
      !room.quickSession || room.quickSession.revision !== room.quickRevision) {
    throw new Error('Quick game is unavailable');
  }
  const session: QuickSession = room.quickSession;
  if (!session.game.players.some(player => player.id === binding.playerId)) {
    throw new Error('Player is not part of this game');
  }
  const transition = transitionQuickSession(roomCode, session, {
    type: binding.type === 'connect' ? 'reconnect' : 'disconnect', playerId: binding.playerId,
  }, now, timing, random);
  await persistQuickTransition(ddb, gamesTable, bankTable, roomCode, session.revision,
    transition.session, transition.events, room.ttl, room.quickHistoryIds, now, binding);
  return {
    state: quickGamePublicState(transition.session.game),
    revision: transition.session.revision,
    deadline: transition.session.deadline,
    events: transition.events,
  };
}

export async function connectQuickPlayer(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string,
  capability: string, connectionId: string, timing: Timing, clock: () => number = Date.now,
  random: (upperExclusive: number) => number = randomInt,
) {
  return retryQuickConflict(() => connectQuickPlayerOnce(
    ddb, gamesTable, bankTable, roomCode, capability, connectionId, timing, clock, random,
  ));
}

async function connectQuickPlayerOnce(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string,
  capability: string, connectionId: string, timing: Timing, clock: () => number,
  random: (upperExclusive: number) => number,
) {
  validate(gamesTable, bankTable, roomCode, connectionId);
  if (!/^[A-Za-z0-9_-]{43}$/.test(capability)) throw new Error('Player authorization required');
  const playerKey = `PLAYER#${capabilityDigest(capability)}`;
  const result = await ddb.send(new GetCommand({
    TableName: gamesTable, Key: { PK: `ROOM#${roomCode}`, SK: playerKey }, ConsistentRead: true,
  }));
  const player = result.Item;
  if (!player || typeof player.playerId !== 'string' || !player.playerId ||
      !Number.isSafeInteger(player.ttl) ||
      (player.connectionId !== undefined && typeof player.connectionId !== 'string')) {
    throw new Error('Player authorization required');
  }
  return updatePresence(ddb, gamesTable, bankTable, roomCode, {
    type: 'connect', playerKey, playerId: player.playerId, connectionId,
    previousConnectionId: player.connectionId,
  }, timing, clock(), random);
}

export async function disconnectQuickPlayer(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string,
  connectionId: string, timing: Timing, clock: () => number = Date.now,
  random: (upperExclusive: number) => number = randomInt,
) {
  return retryQuickConflict(() => disconnectQuickPlayerOnce(
    ddb, gamesTable, bankTable, roomCode, connectionId, timing, clock, random,
  ));
}

async function disconnectQuickPlayerOnce(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string,
  connectionId: string, timing: Timing, clock: () => number,
  random: (upperExclusive: number) => number,
) {
  validate(gamesTable, bankTable, roomCode, connectionId);
  const pk = `ROOM#${roomCode}`;
  const connectionKey = { PK: pk, SK: `QUICK_CONN#${connectionId}` };
  const result = await ddb.send(new GetCommand({ TableName: gamesTable, Key: connectionKey, ConsistentRead: true }));
  if (!result.Item) return { status: 'absent' as const };
  const { playerKey, ttl } = result.Item;
  if (typeof playerKey !== 'string' || !/^PLAYER#[a-f0-9]{64}$/.test(playerKey) ||
      !Number.isSafeInteger(ttl)) throw new Error('Invalid quick connection record');
  const found = await ddb.send(new GetCommand({
    TableName: gamesTable, Key: { PK: pk, SK: playerKey }, ConsistentRead: true,
  }));
  const player = found.Item;
  if (!player || typeof player.playerId !== 'string' || !player.playerId || player.ttl !== ttl) {
    throw new Error('Invalid quick player record');
  }
  if (player.connectionId !== connectionId) {
    await removeSupersededQuickConnection(ddb, gamesTable, roomCode, connectionId, playerKey, ttl);
    return { status: 'superseded' as const };
  }
  const transition = await updatePresence(ddb, gamesTable, bankTable, roomCode, {
    type: 'disconnect', playerKey, playerId: player.playerId, connectionId,
  }, timing, clock(), random);
  return { status: 'disconnected' as const, ...transition };
}
