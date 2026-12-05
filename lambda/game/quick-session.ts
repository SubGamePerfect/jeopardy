import { randomUUID } from 'crypto';
import {
  buzzQuickGame, expireQuickQuestion, QuickGame, selectQuickQuestion, setQuickPlayerConnected, submitQuickAnswer,
} from './quick-game';
import { QuestionValue } from '../question-bank/selection';
import { createPublicGameEvent, GameEvent, GameEventPayload } from './events';

export interface QuickSession {
  game: QuickGame;
  revision: number;
  eventSequence: number;
  eventStreamId: string;
  deadline: number | null;
  /** Per-room timing chosen at setup; falls back to the caller's default timing when absent. */
  timing?: Timing;
  wrongAnswerPenalty?: boolean;
  questionSource?: 'set';
}

export type QuickAction =
  | { type: 'select'; playerId: string; categorySlug: string; value: QuestionValue }
  | { type: 'buzz'; playerId: string }
  | { type: 'answer'; playerId: string; answer: string; verdict?: boolean }
  | { type: 'disconnect'; playerId: string }
  | { type: 'reconnect'; playerId: string }
  | { type: 'expire' };

export interface Timing {
  chooseMs: number;
  buzzMs: number;
  answerMs: number;
  /** Buzz window after a wrong answer; defaults to buzzMs. */
  stealMs?: number;
}

function deadline(game: QuickGame, now: number, timing: Timing): number | null {
  if (game.phase === 'ended' || (game.phase === 'choosing' && !game.chooserId)) return null;
  const duration = game.phase === 'choosing' ? timing.chooseMs :
    game.phase === 'buzzing' ? (game.failedPlayerIds.length && timing.stealMs ? timing.stealMs : timing.buzzMs) :
      timing.answerMs;
  return now + duration;
}

function clue(game: QuickGame) {
  const category = game.board.find(item => item.slug === game.active?.categorySlug);
  const question = category?.questions.find(item => item.value === game.active?.value);
  if (!category || !question) throw new Error('Active question not found');
  return { questionId: question.id, ...(question.revision === undefined ? {} : { questionRevision: question.revision }),
    category: category.name, value: question.value };
}

function playerName(game: QuickGame, id: string): string {
  const player = game.players.find(item => item.id === id);
  if (!player) throw new Error('Player not found');
  return player.name;
}

export function newQuickSession(game: QuickGame, now: number, timing: Timing): QuickSession {
  validateTiming(now, timing);
  return { game, revision: 0, eventSequence: 0, eventStreamId: randomUUID(), deadline: deadline(game, now, timing) };
}

export function startQuickSession(
  roomCode: string, game: QuickGame, now: number, timing: Timing,
): { session: QuickSession; events: GameEvent[] } {
  if (!roomCode.trim() || game.phase !== 'choosing' || !game.chooserId) {
    throw new Error('Invalid quick game start');
  }
  const session = newQuickSession(game, now, timing);
  const payloads: GameEventPayload[] = [
    { type: 'game_started' },
    { type: 'chooser_selected', playerName: playerName(game, game.chooserId) },
  ];
  const events = payloads.map((payload, index) => createPublicGameEvent({
    version: 1, eventId: `${roomCode}#${session.eventStreamId}#${index + 1}`, roomCode, sequence: index + 1,
    occurredAt: new Date(now).toISOString(),
  }, payload));
  return { session: { ...session, eventSequence: events.length }, events };
}

function validateTiming(now: number, timing: Timing): void {
  if (!Number.isSafeInteger(now) || now < 0 ||
      [timing.chooseMs, timing.buzzMs, timing.answerMs, timing.stealMs ?? timing.buzzMs]
        .some(value => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error('Invalid game clock');
  }
}

export function transitionQuickSession(
  roomCode: string, session: QuickSession, action: QuickAction, now: number, timing: Timing,
  random: (upperExclusive: number) => number,
): { session: QuickSession; events: GameEvent[] } {
  timing = session.timing ?? timing;
  validateTiming(now, timing);
  const wrongAnswerPenalty = session.wrongAnswerPenalty ?? true;
  if (!roomCode.trim()) throw new Error('Room code is required');
  if (!session.eventStreamId) throw new Error('Quick game event stream ID is required');
  if ((action.type === 'disconnect' || action.type === 'reconnect') &&
      session.deadline !== null && now >= session.deadline) {
    const expired = transitionQuickSession(roomCode, session, { type: 'expire' }, now, timing, random);
    const presence = transitionQuickSession(roomCode, expired.session, action, now, timing, random);
    return {
      session: { ...presence.session, revision: session.revision + 1 },
      events: [...expired.events, ...presence.events],
    };
  }
  let game = session.game;
  const before = game;
  const events: GameEventPayload[] = [];
  if (action.type !== 'expire' && session.deadline !== null && now >= session.deadline) {
    throw new Error('Game deadline expired');
  }

  switch (action.type) {
    case 'select':
      game = selectQuickQuestion(game, action.playerId, action.categorySlug, action.value);
      events.push({ type: 'clue_selected', clue: clue(game), playerName: playerName(game, action.playerId) });
      break;
    case 'buzz':
      game = buzzQuickGame(game, action.playerId);
      events.push({ type: 'player_buzzed', clue: clue(game), playerName: playerName(game, action.playerId) });
      break;
    case 'answer': {
      const active = clue(game);
      const result = submitQuickAnswer(game, action.playerId, action.answer,
        { random, wrongAnswerPenalty, verdict: action.verdict });
      game = result.game;
      events.push(result.correct
        ? { type: 'answer_correct', clue: active, playerName: playerName(game, action.playerId), answer: game.revealedAnswer! }
        : { type: 'answer_incorrect', clue: active, playerName: playerName(game, action.playerId) });
      break;
    }
    case 'disconnect':
    case 'reconnect':
      game = setQuickPlayerConnected(game, action.playerId, action.type === 'reconnect', random);
      break;
    case 'expire':
      if (session.deadline === null || now < session.deadline) throw new Error('Game deadline has not expired');
      if (game.phase === 'choosing') {
        const remaining = game.board.flatMap(category => category.questions
          .filter(question => !game.usedQuestionIds.includes(question.id))
          .map(question => ({ slug: category.slug, value: question.value })));
        if (!remaining.length || !game.chooserId) throw new Error('No eligible question chooser');
        const index = random(remaining.length);
        if (!Number.isInteger(index) || index < 0 || index >= remaining.length) throw new Error('Invalid random question index');
        game = selectQuickQuestion(game, game.chooserId, remaining[index].slug, remaining[index].value);
        events.push({ type: 'clue_selected', clue: clue(game), playerName: playerName(game, before.chooserId!) });
      } else {
        events.push({ type: 'answer_timeout', clue: clue(game) });
        game = expireQuickQuestion(game, random, wrongAnswerPenalty);
      }
      break;
  }
  if (!before.active && game.active) {
    const category = game.board.find(item => item.slug === game.active?.categorySlug);
    const question = category?.questions.find(item => item.value === game.active?.value);
    if (!question) throw new Error('Selected question not found');
    events.push({ type: 'clue_presented', clue: clue(game), clueText: question.clue });
  }
  if (before.active && !game.active && game.revealedAnswer !== null) {
    events.push({ type: 'answer_revealed', clue: clue(before), answer: game.revealedAnswer });
  }
  if (game.players.some((player, index) => player.score !== before.players[index]?.score)) {
    events.push({ type: 'scores_updated', scores: Object.fromEntries(game.players.map(player => [player.id, player.score])) });
  }
  if (game.phase === 'ended' && before.phase !== 'ended') {
    events.push({ type: 'game_ended', scores: Object.fromEntries(game.players.map(player => [player.id, player.score])) });
  } else if (game.phase === 'choosing' && game.chooserId && game.chooserId !== before.chooserId) {
    events.push({ type: 'chooser_selected', playerName: playerName(game, game.chooserId) });
  }
  let sequence = session.eventSequence;
  const published = events.map(payload => createPublicGameEvent({
    version: 1, eventId: `${roomCode}#${session.eventStreamId}#${++sequence}`, roomCode, sequence,
    occurredAt: new Date(now).toISOString(),
  }, payload));
  const phaseChanged = game.phase !== before.phase || game.chooserId !== before.chooserId ||
    (before.active !== null && game.active === null);
  return {
    session: {
      ...session, game, revision: session.revision + 1, eventSequence: sequence, eventStreamId: session.eventStreamId,
      deadline: phaseChanged ? deadline(game, now, timing) : session.deadline,
    },
    events: published,
  };
}
