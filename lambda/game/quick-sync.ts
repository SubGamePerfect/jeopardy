import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { GameEvent } from './events';
import { quickGamePublicState } from './quick-game';
import { capabilityDigest, verifyRoomCapability } from './room-capability';
import { lookupQuickConnection } from './quick-connections';

type QuickViewer = { role: 'display' | 'player'; capability: string } |
  { role: 'connection'; connectionId: string };

export async function readQuickGameState(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  roomCode: string,
  viewer: QuickViewer,
  afterSequence: number,
  now: number,
) {
  if (!tableName || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      !viewer || !['display', 'player', 'connection'].includes(viewer.role) ||
      (viewer.role !== 'connection' && !/^[A-Za-z0-9_-]{43}$/.test(viewer.capability)) ||
      !Number.isSafeInteger(afterSequence) || afterSequence < 0 ||
      !Number.isSafeInteger(now) || now < 0) {
    throw new Error('Invalid quick game sync request');
  }
  const key = { PK: `ROOM#${roomCode}`, SK: 'META' };
  const result = await ddb.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
  const room = result.Item;
  if (!room || room.mode !== 'quick' || room.status !== 'active' ||
      !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000) ||
      !room.quickSession || !Number.isSafeInteger(room.quickRevision) ||
      room.quickSession.revision !== room.quickRevision ||
      typeof room.quickSession.eventStreamId !== 'string' || !room.quickSession.eventStreamId ||
      !Number.isSafeInteger(room.quickSession.eventSequence) || room.quickSession.eventSequence < 0) {
    throw new Error('Quick game is unavailable');
  }
  let playerId: string | null = null;
  const connection = viewer.role === 'connection'
    ? await lookupQuickConnection(ddb, tableName, viewer.connectionId, now) : null;
  if (viewer.role === 'connection' && (!connection || connection.roomCode !== roomCode || connection.ttl !== room.ttl)) {
    throw new Error('Quick connection authorization required');
  }
  if (viewer.role === 'display') {
    if (!verifyRoomCapability(viewer.capability, room.displayCapabilityHash)) {
      throw new Error('Display authorization required');
    }
  } else if (viewer.role === 'connection' && connection?.role === 'display') {
    if (room.quickDisplayConnectionId !== viewer.connectionId) throw new Error('Display connection was replaced');
  } else {
    const playerKey = viewer.role === 'player' ? `PLAYER#${capabilityDigest(viewer.capability)}` :
      connection?.role === 'player' ? connection.playerKey : undefined;
    if (!playerKey) throw new Error('Player authorization required');
    const player = await ddb.send(new GetCommand({
      TableName: tableName,
      Key: { PK: key.PK, SK: playerKey },
      ConsistentRead: true,
    }));
    if (!player.Item || typeof player.Item.playerId !== 'string' || player.Item.ttl !== room.ttl ||
        (viewer.role === 'connection' && player.Item.connectionId !== viewer.connectionId) ||
        !room.quickSession.game.players.some((item: { id: string }) => item.id === player.Item?.playerId)) {
      throw new Error('Player authorization required');
    }
    playerId = player.Item.playerId;
  }
  const lastSequence: number = room.quickSession.eventSequence;
  if (afterSequence > lastSequence) throw new Error('Invalid event cursor');
  const events: GameEvent[] = [];
  if (afterSequence < lastSequence) {
    const page = await ddb.send(new QueryCommand({
      TableName: tableName, ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
      ExpressionAttributeValues: {
        ':pk': key.PK, ':from': `EVENT#${String(afterSequence + 1).padStart(16, '0')}`,
        ':to': `EVENT#${String(lastSequence).padStart(16, '0')}`,
      },
      Limit: 100,
    }));
    for (const item of page.Items ?? []) {
      const event = item.event as GameEvent;
      if (item.ttl !== room.ttl || !event || event.roomCode !== roomCode ||
          event.eventId !== `${roomCode}#${room.quickSession.eventStreamId}#${event.sequence}` ||
          event.sequence !== afterSequence + events.length + 1) {
        throw new Error('Invalid quick game event history');
      }
      events.push(event);
    }
    if (!events.length) throw new Error('Quick game event history is incomplete');
    if (!page.LastEvaluatedKey && events[events.length - 1].sequence !== lastSequence) {
      throw new Error('Quick game event history is incomplete');
    }
  }
  return {
    playerId,
    state: quickGamePublicState(room.quickSession.game),
    revision: room.quickRevision,
    deadline: room.quickSession.deadline,
    interlude: room.quickSession.interlude ?? null,
    // Relative, so each device times the buzzer off its own clock rather than trusting it matches the server's.
    buzzOpensInMs: typeof room.quickSession.buzzOpensAt === 'number' && room.quickSession.buzzOpensAt > now
      ? room.quickSession.buzzOpensAt - now : 0,
    events,
    nextSequence: events.length ? events[events.length - 1].sequence : afterSequence,
    latestSequence: lastSequence,
  };
}
