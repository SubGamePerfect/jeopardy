import { randomInt } from 'crypto';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { quickGamePublicState } from './quick-game';
import { persistQuickTransition } from './quick-persistence';
import { QuickSession, Timing, transitionQuickSession } from './quick-session';
import { retryQuickConflict } from './quick-retry';

export async function processQuickDeadline(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  roomCode: string,
  expectedRevision: number,
  expectedDeadline: number,
  timing: Timing,
  clock: () => number = Date.now,
  random: (upperExclusive: number) => number = randomInt,
  expectedRoomTtl?: number,
) {
  return retryQuickConflict(() => processQuickDeadlineOnce(
    ddb, gamesTable, bankTable, roomCode, expectedRevision, expectedDeadline, timing, clock, random, expectedRoomTtl,
  ));
}

async function processQuickDeadlineOnce(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  roomCode: string,
  expectedRevision: number,
  expectedDeadline: number,
  timing: Timing,
  clock: () => number,
  random: (upperExclusive: number) => number,
  expectedRoomTtl?: number,
) {
  if (!gamesTable || !bankTable || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      !Number.isSafeInteger(expectedDeadline) || expectedDeadline < 0 ||
      (expectedRoomTtl !== undefined && (!Number.isSafeInteger(expectedRoomTtl) || expectedRoomTtl < 0))) {
    throw new Error('Invalid quick game deadline request');
  }
  const result = await ddb.send(new GetCommand({
    TableName: gamesTable, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
  }));
  const room = result.Item;
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid game clock');
  if (!room || room.mode !== 'quick' || room.status !== 'active' ||
      (Number.isSafeInteger(room.ttl) && room.ttl <= Math.floor(now / 1000))) {
    return { status: 'superseded' as const };
  }
  if (!Number.isSafeInteger(room.ttl) ||
      !Number.isSafeInteger(room.quickRevision) || !Array.isArray(room.quickHistoryIds) ||
      !room.quickSession || room.quickSession.revision !== room.quickRevision) {
    throw new Error('Quick game is unavailable');
  }
  if (expectedRoomTtl !== undefined && room.ttl !== expectedRoomTtl) return { status: 'superseded' as const };
  const session: QuickSession = room.quickSession;
  if (session.revision !== expectedRevision || session.deadline !== expectedDeadline) {
    return { status: 'superseded' as const };
  }
  if (now < expectedDeadline) throw new Error('Game deadline has not expired');
  const transition = transitionQuickSession(roomCode, session, { type: 'expire' }, now, timing, random);
  await persistQuickTransition(ddb, gamesTable, bankTable, roomCode, session.revision,
    transition.session, transition.events, room.ttl, room.quickHistoryIds, now);
  return {
    status: 'advanced' as const,
    state: quickGamePublicState(transition.session.game),
    revision: transition.session.revision,
    deadline: transition.session.deadline,
    events: transition.events,
  };
}
