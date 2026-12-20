import { randomInt } from 'crypto';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { QuestionValue, QUESTION_VALUES } from '../question-bank/selection';
import { activeQuestion, quickGamePublicState } from './quick-game';
import { AnswerModel, judgeAnswer } from './answer-judge';
import { persistQuickTransition } from './quick-persistence';
import { openQuickBuzzer, QuickAction, QuickSession, Timing, transitionQuickSession } from './quick-session';
import { retryQuickConflict } from './quick-retry';

/** The display (TV) reports that the host's category callout for this clue has finished playing. */
export async function applyQuickCalloutDone(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string, roomCode: string, connectionId: string,
  categorySlug: string, value: QuestionValue, timing: Timing, clock: () => number = Date.now,
): Promise<{ revision: number }> {
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) || !categorySlug || categorySlug.length > 100 ||
      !QUESTION_VALUES.includes(value)) throw new Error('Invalid quick game action');
  return retryQuickConflict(async () => {
    const room = (await ddb.send(new GetCommand({
      TableName: gamesTable, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
    }))).Item;
    const now = clock();
    if (!room || room.mode !== 'quick' || room.status !== 'active' || !room.quickSession ||
        room.quickSession.revision !== room.quickRevision || !Array.isArray(room.quickHistoryIds)) {
      throw new Error('Quick game is unavailable');
    }
    if (room.quickDisplayConnectionId !== connectionId) throw new Error('Display authorization required');
    const session: QuickSession = room.quickSession;
    const next = openQuickBuzzer(session, categorySlug, value, now, timing);
    if (!next) return { revision: session.revision };
    await persistQuickTransition(ddb, gamesTable, bankTable, roomCode, session.revision, next, [], room.ttl,
      room.quickHistoryIds, now);
    return { revision: next.revision };
  });
}

export type QuickPlayerAction =
  | { type: 'select'; categorySlug: string; value: QuestionValue }
  | { type: 'buzz' }
  | { type: 'answer'; answer: string };

export async function applyQuickPlayerAction(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  roomCode: string,
  connectionId: string,
  action: QuickPlayerAction,
  timing: Timing,
  clock: () => number = Date.now,
  random: (upperExclusive: number) => number = randomInt,
  answerModel?: AnswerModel,
) {
  const verdicts = new Map<string, boolean>();
  return retryQuickConflict(() => applyQuickPlayerActionOnce(
    ddb, gamesTable, bankTable, roomCode, connectionId, action, timing, clock, random, answerModel, verdicts,
  ));
}

async function applyQuickPlayerActionOnce(
  ddb: DynamoDBDocumentClient,
  gamesTable: string,
  bankTable: string,
  roomCode: string,
  connectionId: string,
  action: QuickPlayerAction,
  timing: Timing,
  clock: () => number,
  random: (upperExclusive: number) => number,
  answerModel: AnswerModel | undefined,
  verdicts: Map<string, boolean>,
) {
  if (!gamesTable || !bankTable || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(roomCode) ||
      typeof connectionId !== 'string' || !connectionId || connectionId.length > 128 ||
      /[\u0000-\u001f\u007f]/u.test(connectionId)) throw new Error('Invalid quick game credentials');
  if (!action || !['select', 'buzz', 'answer'].includes(action.type) ||
      (action.type === 'answer' && (typeof action.answer !== 'string' || !action.answer.trim() || action.answer.length > 500)) ||
      (action.type === 'select' && (typeof action.categorySlug !== 'string' || !action.categorySlug.trim() ||
        action.categorySlug.length > 100 || !QUESTION_VALUES.includes(action.value)))) {
    throw new Error('Invalid quick game action');
  }
  const key = { PK: `ROOM#${roomCode}`, SK: 'META' };
  const [roomResult, connectionResult] = await Promise.all([
    ddb.send(new GetCommand({ TableName: gamesTable, Key: key, ConsistentRead: true })),
    ddb.send(new GetCommand({
      TableName: gamesTable, Key: { PK: key.PK, SK: `QUICK_CONN#${connectionId}` }, ConsistentRead: true,
    })),
  ]);
  const room = roomResult.Item;
  const connection = connectionResult.Item;
  const now = clock();
  if (!room || room.mode !== 'quick' || room.status !== 'active' ||
      !Number.isSafeInteger(room.ttl) || room.ttl <= Math.floor(now / 1000) ||
      !Number.isSafeInteger(room.quickRevision) || !Array.isArray(room.quickHistoryIds) ||
      !room.quickSession || room.quickSession.revision !== room.quickRevision) {
    throw new Error('Quick game is unavailable');
  }
  if (!connection || connection.ttl !== room.ttl || typeof connection.playerKey !== 'string' ||
      !/^PLAYER#[a-f0-9]{64}$/.test(connection.playerKey)) {
    throw new Error('Player authorization required');
  }
  const playerResult = await ddb.send(new GetCommand({
    TableName: gamesTable, Key: { PK: key.PK, SK: connection.playerKey }, ConsistentRead: true,
  }));
  const player = playerResult.Item;
  if (!player || typeof player.playerId !== 'string' || player.ttl !== room.ttl ||
      player.connectionId !== connectionId) {
    throw new Error('Player authorization required');
  }
  const session: QuickSession = room.quickSession;
  let playerAction: QuickAction = { ...action, playerId: player.playerId };
  if (action.type === 'answer' && session.game.phase === 'answering' && session.game.buzzedPlayerId === player.playerId) {
    const question = activeQuestion(session.game);
    const category = session.game.board.find(item => item.slug === session.game.active?.categorySlug);
    if (!verdicts.has(question.id)) verdicts.set(question.id, await judgeAnswer({
      ...question,
      categoryAnswers: category?.questions.map(item => item.answer) ?? [],
      userWritten: session.questionSource === 'set',
    }, action.answer, answerModel));
    playerAction = { ...playerAction, type: 'answer', answer: action.answer, verdict: verdicts.get(question.id) };
  }
  const result = transitionQuickSession(roomCode, session, playerAction, now, timing, random);
  await persistQuickTransition(ddb, gamesTable, bankTable, roomCode, session.revision,
    result.session, result.events, room.ttl, room.quickHistoryIds, now,
    { type: 'action', playerKey: connection.playerKey, playerId: player.playerId, connectionId });
  return {
    state: quickGamePublicState(result.session.game),
    revision: result.session.revision,
    deadline: result.session.deadline,
    interlude: result.session.interlude ?? null,
    events: result.events,
  };
}
