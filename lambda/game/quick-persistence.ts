import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { GameEvent } from './events';
import { PreparedQuickGame } from './quick-generation';
import { QuickSession } from './quick-session';

export type QuickPresenceBinding =
  | { type: 'connect'; playerKey: string; playerId: string; connectionId: string; previousConnectionId?: string }
  | { type: 'disconnect'; playerKey: string; playerId: string; connectionId: string };

export type QuickConnectionGuard =
  | QuickPresenceBinding
  | { type: 'action'; playerKey: string; playerId: string; connectionId: string };

export async function persistQuickStart(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  roomCode: string,
  lobbyRevision: number,
  prepared: PreparedQuickGame,
  ttl: number,
  now: number,
  displayConnectionId?: string,
): Promise<void> {
  const { session, events, bankVersion } = prepared;
  if (!gamesTable || !bankTable || !roomCode || !bankVersion ||
      !Number.isSafeInteger(lobbyRevision) || lobbyRevision < 0 ||
      !Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(now) || now < 0 ||
      ttl <= Math.floor(now / 1000) ||
      (displayConnectionId !== undefined && (!displayConnectionId || displayConnectionId.length > 128 ||
        /[\u0000-\u001f\u007f]/u.test(displayConnectionId))) ||
      typeof prepared.repeatedParticipantHistory !== 'boolean' ||
      !prepared.historyIds.length ||
      prepared.historyIds.some(id => !/^BROWSER#[a-f0-9]{64}$/.test(id)) ||
      new Set(prepared.historyIds).size !== prepared.historyIds.length ||
      typeof session.eventStreamId !== 'string' || !session.eventStreamId ||
      session.revision !== 0 || session.eventSequence !== events.length ||
      events.length !== 2 || events[0].type !== 'game_started' || events[1].type !== 'chooser_selected' ||
      events.some((event, index) => event.roomCode !== roomCode || event.sequence !== index + 1 ||
        event.eventId !== `${roomCode}#${session.eventStreamId}#${index + 1}`)) {
    throw new Error('Invalid quick game start');
  }
  await ddb.send(new TransactWriteCommand({
    TransactItems: [
      {
        Update: {
          TableName: gamesTable,
          Key: { PK: `ROOM#${roomCode}`, SK: 'META' },
          UpdateExpression: 'SET #status = :active, quickSession = :session, quickRevision = :zero, quickHistoryIds = :history, quickRepeatedParticipantHistory = :repeated, quickBankVersion = :bankVersion',
          ConditionExpression: '#mode = :mode AND #status = :lobby AND lobbyRevision = :revision AND #ttl = :ttl AND #ttl > :now' +
            (displayConnectionId === undefined ? '' : ' AND quickDisplayConnectionId = :display'),
          ExpressionAttributeNames: { '#ttl': 'ttl', '#mode': 'mode', '#status': 'status' },
          ExpressionAttributeValues: {
            ':mode': 'quick', ':lobby': 'lobby', ':active': 'active', ':revision': lobbyRevision,
            ':ttl': ttl, ':now': Math.floor(now / 1000), ':session': session, ':zero': 0, ':history': prepared.historyIds,
            ':repeated': prepared.repeatedParticipantHistory, ':bankVersion': bankVersion,
            ...(displayConnectionId === undefined ? {} : { ':display': displayConnectionId }),
          },
        },
      },
      {
        ConditionCheck: {
          TableName: bankTable, Key: { PK: 'BANK', SK: 'ACTIVE' },
          ConditionExpression: '#status = :ready AND #version = :version AND contains(clearedSources, :trivia) AND contains(clearedSources, :search) AND contains(clearedSources, :quasar)',
          ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
          ExpressionAttributeValues: {
            ':ready': 'ready', ':version': bankVersion, ':trivia': 'triviaqa', ':search': 'searchqa', ':quasar': 'quasar-t',
          },
        },
      },
      ...events.map(event => ({
        Put: {
          TableName: gamesTable,
          Item: {
            PK: `ROOM#${roomCode}`, SK: `EVENT#${String(event.sequence).padStart(16, '0')}`,
            event, ttl,
          },
          ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :nowSeconds',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':nowSeconds': Math.floor(now / 1000) },
        },
      })),
    ],
  }));
}

export async function persistQuickTransition(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  bankTable: string,
  roomCode: string,
  previousRevision: number,
  next: QuickSession,
  events: readonly GameEvent[],
  ttl: number,
  historyIds: readonly string[],
  now: number,
  binding?: QuickConnectionGuard,
): Promise<void> {
  if (!tableName || !bankTable || !roomCode || !Number.isSafeInteger(previousRevision) || previousRevision < 0 ||
      next.revision !== previousRevision + 1 || !Number.isSafeInteger(ttl) || !Number.isSafeInteger(now) ||
      now < 0 || ttl <= Math.floor(now / 1000) ||
      !historyIds.length || historyIds.length > 10 ||
      typeof next.eventStreamId !== 'string' || !next.eventStreamId ||
      new Set(historyIds).size !== historyIds.length ||
      historyIds.some(id => !/^BROWSER#[a-f0-9]{64}$/.test(id))) {
    throw new Error('Invalid quick game transition');
  }
  if (events.some((event, index) =>
    event.roomCode !== roomCode || event.sequence !== next.eventSequence - events.length + index + 1 ||
    event.eventId !== `${roomCode}#${next.eventStreamId}#${event.sequence}`)) {
    throw new Error('Invalid quick game events');
  }
  const presented = events.filter(event => event.type === 'clue_presented');
  if (presented.length > 1 || presented.some(event => !/^[a-f0-9]{64}$/.test(event.clue.questionId))) {
    throw new Error('Invalid question exposure');
  }
  const exposure = presented[0];
  if (exposure) {
    const active = next.game.active;
    const question = next.game.board.find(category => category.slug === active?.categorySlug)
      ?.questions.find(item => item.value === active?.value);
    if (!question || question.id !== exposure.clue.questionId || exposure.occurredAt !== new Date(now).toISOString()) {
      throw new Error('Question exposure does not match the transition');
    }
  }
  const usageKeys = exposure ? ['GLOBAL', ...historyIds.map(id => `USER#${id}`)] : [];
  const presenceWrites = binding ? quickConnectionWrites(tableName, roomCode, ttl, next, binding) : [];
  if (events.length + usageKeys.length + presenceWrites.length + 1 > 100) throw new Error('Too many quick game writes');
  await ddb.send(new TransactWriteCommand({
    TransactItems: [
      {
        Update: {
          TableName: tableName,
          Key: { PK: `ROOM#${roomCode}`, SK: 'META' },
          UpdateExpression: 'SET quickSession = :session, quickRevision = :next',
          ConditionExpression: 'quickRevision = :previous AND quickSession.eventStreamId = :stream AND #mode = :mode AND #status = :active AND #ttl = :ttl AND #ttl > :nowSeconds AND quickHistoryIds = :history',
          ExpressionAttributeNames: { '#ttl': 'ttl', '#mode': 'mode', '#status': 'status' },
          ExpressionAttributeValues: {
            ':session': next, ':next': next.revision, ':previous': previousRevision, ':mode': 'quick',
            ':active': 'active', ':ttl': ttl, ':nowSeconds': Math.floor(now / 1000), ':history': historyIds,
            ':stream': next.eventStreamId,
          },
        },
      },
      ...events.map(event => ({
        Put: {
          TableName: tableName,
          Item: {
            PK: `ROOM#${roomCode}`, SK: `EVENT#${String(event.sequence).padStart(16, '0')}`,
            event, ttl,
          },
          ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :nowSeconds',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':nowSeconds': Math.floor(now / 1000) },
        },
      })),
      ...usageKeys.map(sk => ({
        Update: {
          TableName: bankTable,
          Key: { PK: `QUESTION#${exposure!.clue.questionId}`, SK: sk },
          UpdateExpression: sk === 'GLOBAL' ? 'SET lastUsedAt = :now' : 'SET lastUsedAt = :now, #ttl = :expires',
          ConditionExpression: 'attribute_not_exists(lastUsedAt) OR lastUsedAt <= :now',
          ...(sk === 'GLOBAL' ? {} : { ExpressionAttributeNames: { '#ttl': 'ttl' } }),
          ExpressionAttributeValues: {
            ':now': now,
            ...(sk === 'GLOBAL' ? {} : { ':expires': Math.floor(now / 1000) + 90 * 24 * 60 * 60 }),
          },
        },
      })),
      ...presenceWrites,
    ],
  }));
}

function quickConnectionWrites(table: string, roomCode: string, ttl: number, next: QuickSession, binding: QuickConnectionGuard) {
  const { playerKey, playerId, connectionId } = binding;
  const validConnection = (value: string) => value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);
  const player = next.game.players.find(item => item.id === playerId);
  if (!/^PLAYER#[a-f0-9]{64}$/.test(playerKey) || !validConnection(connectionId) ||
      !player || player.connected !== (binding.type !== 'disconnect') ||
      (binding.type === 'connect' && binding.previousConnectionId !== undefined &&
        !validConnection(binding.previousConnectionId))) {
    throw new Error('Invalid quick game presence binding');
  }
  const pk = `ROOM#${roomCode}`;
  if (binding.type === 'action') {
    return [{ ConditionCheck: {
      TableName: table, Key: { PK: pk, SK: playerKey },
      ConditionExpression: 'playerId = :player AND #ttl = :ttl AND connectionId = :conn',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':player': playerId, ':ttl': ttl, ':conn': connectionId },
    } }];
  }
  if (binding.type === 'connect') {
    const previous = binding.previousConnectionId;
    return [
      { Update: {
        TableName: table, Key: { PK: pk, SK: playerKey },
        UpdateExpression: 'SET connectionId = :conn',
        ConditionExpression: `playerId = :player AND #ttl = :ttl AND ${previous === undefined ? 'attribute_not_exists(connectionId)' : 'connectionId = :prior'}`,
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':conn': connectionId, ':player': playerId, ':ttl': ttl,
          ...(previous === undefined ? {} : { ':prior': previous }),
        },
      } },
      { Put: {
        TableName: table,
        Item: { PK: pk, SK: `QUICK_CONN#${connectionId}`, connId: connectionId, roomCode, playerKey, ttl },
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
      { Put: {
        TableName: table,
        Item: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META', roomCode, role: 'player', playerKey, ttl },
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
    ];
  }
  return [
    { Update: {
      TableName: table, Key: { PK: pk, SK: playerKey },
      UpdateExpression: 'REMOVE connectionId',
      ConditionExpression: 'playerId = :player AND #ttl = :ttl AND connectionId = :conn',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':player': playerId, ':ttl': ttl, ':conn': connectionId },
    } },
    { Delete: {
      TableName: table, Key: { PK: pk, SK: `QUICK_CONN#${connectionId}` },
      ConditionExpression: 'playerKey = :playerKey AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':playerKey': playerKey, ':ttl': ttl },
    } },
    { Delete: {
      TableName: table, Key: { PK: `QUICK_CONNECTION#${connectionId}`, SK: 'META' },
      ConditionExpression: 'roomCode = :room AND playerKey = :playerKey AND #ttl = :ttl',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':room': roomCode, ':playerKey': playerKey, ':ttl': ttl },
    } },
  ];
}
