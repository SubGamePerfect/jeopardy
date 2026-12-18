import { randomInt } from 'crypto';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { GameEvent } from './events';
import { QuickBank, prepareQuickGame } from './quick-generation';
import { readQuickLobbySnapshot } from './quick-lobby-snapshot';
import { persistQuickStart } from './quick-persistence';
import { startQuickSession, Timing, withHostPacing } from './quick-session';
import { retryQuickConflict } from './quick-retry';
import { parseQuickSettings, quickSettingsTiming } from './quick-settings';
import { verifyRoomCapability } from './room-capability';
import { savedBoardCategories } from './saved-board';
import { startQuickGame } from './quick-game';
import { hostPersona, recordedHost } from '../host/hosts';

export async function startQuickLobby(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  bank: QuickBank,
  roomCode: string,
  displayCapability: string,
  timing: Timing,
  clock: () => number = Date.now,
  random: (upperExclusive: number) => number = randomInt,
  displayConnectionId?: string,
) {
  return retryQuickConflict(() => startQuickLobbyOnce(
    ddb, gamesTable, bankTable, bank, roomCode, displayCapability, timing, clock, random, displayConnectionId,
  ));
}

async function startQuickLobbyOnce(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  bank: QuickBank,
  roomCode: string,
  displayCapability: string,
  timing: Timing,
  clock: () => number,
  random: (upperExclusive: number) => number,
  displayConnectionId?: string,
) {
  const now = clock();
  if (!gamesTable || !bankTable || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      !Number.isSafeInteger(now) || now < 0) throw new Error('Invalid quick lobby request');
  const key = { PK: `ROOM#${roomCode}`, SK: 'META' };
  const result = await ddb.send(new GetCommand({ TableName: gamesTable, Key: key, ConsistentRead: true }));
  const room = result.Item;
  if (!room || room.mode !== 'quick' || !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000)) {
    throw new Error('Quick lobby is unavailable');
  }
  if (!verifyRoomCapability(displayCapability, room.displayCapabilityHash)) {
    throw new Error('Display authorization required');
  }
  if (displayConnectionId !== undefined && room.quickDisplayConnectionId !== displayConnectionId) {
    throw new Error('Display connection was replaced');
  }
  if (room.status === 'active') {
    if (!room.quickSession || !Number.isSafeInteger(room.quickRevision) ||
        room.quickSession.revision !== room.quickRevision ||
        typeof room.quickSession.eventStreamId !== 'string' || !room.quickSession.eventStreamId ||
        !Number.isSafeInteger(room.quickSession.eventSequence) || room.quickSession.eventSequence < 2 ||
        typeof room.quickRepeatedParticipantHistory !== 'boolean') {
      throw new Error('Invalid started quick game');
    }
    const records = await Promise.all([1, 2].map(sequence => ddb.send(new GetCommand({
      TableName: gamesTable,
      Key: { PK: key.PK, SK: `EVENT#${String(sequence).padStart(16, '0')}` },
      ConsistentRead: true,
    }))));
    if (records.some(record => record.Item?.ttl !== room.ttl)) throw new Error('Invalid quick game start events');
    const events = records.map(record => record.Item?.event as GameEvent | undefined);
    if (!events[0] || events[0].roomCode !== roomCode || events[0].sequence !== 1 || events[0].type !== 'game_started' ||
        events[0].eventId !== `${roomCode}#${room.quickSession.eventStreamId}#1` ||
        !events[1] || events[1].roomCode !== roomCode || events[1].sequence !== 2 || events[1].type !== 'chooser_selected' ||
        events[1].eventId !== `${roomCode}#${room.quickSession.eventStreamId}#2`) {
      throw new Error('Invalid quick game start events');
    }
    return { session: room.quickSession, events: [events[0], events[1]],
      repeatedParticipantHistory: room.quickRepeatedParticipantHistory };
  }
  if (room.status !== 'lobby') throw new Error('Quick lobby is unavailable');
  const snapshot = await readQuickLobbySnapshot(
    ddb, gamesTable, roomCode, displayCapability, now,
  );
  const settings = room.quickSettings === undefined ? null : parseQuickSettings(room.quickSettings);
  const roomTiming = settings ? quickSettingsTiming(settings) : timing;
  const saved = room.quickSetId !== undefined;
  if (saved && typeof room.quickSetId !== 'string') throw new Error('Invalid saved board identifier');
  const prepared = saved ? {
    session: { game: startQuickGame(savedBoardCategories(room.quickSetId, room.quickBoard),
      snapshot.participants.map(({ player }) => player), random, 'set') },
    bankVersion: null, questionIds: [],
    historyIds: [...new Set(snapshot.participants.map(({ historyId }) => historyId))],
    repeatedParticipantHistory: false,
  } : await prepareQuickGame(bank, roomCode, snapshot.participants, clock(), roomTiming, random, settings?.difficulty ?? 'party');
  const committedAt = clock();
  const started = startQuickSession(roomCode, prepared.session.game, committedAt, roomTiming);
  if (saved) started.session.questionSource = 'set';
  if (settings) {
    started.session = { ...started.session, timing: roomTiming, wrongAnswerPenalty: settings.wrongAnswerPenalty };
    if (hostPersona(settings.host)) started.session = withHostPacing(started.session, committedAt, roomTiming);
    else if (recordedHost(settings.host)) started.session = withHostPacing(started.session, committedAt, roomTiming, false);
  }
  const next = { ...prepared, ...started };
  await persistQuickStart(ddb, gamesTable, bankTable, roomCode, snapshot.revision, next, snapshot.ttl, committedAt, displayConnectionId);
  return {
    session: next.session,
    events: next.events,
    repeatedParticipantHistory: next.repeatedParticipantHistory,
  };
}
