import { randomUUID } from 'crypto';
import {
  buzzQuickGame, expireQuickQuestion, QuickGame, selectQuickQuestion, setQuickPlayerConnected, submitQuickAnswer,
} from './quick-game';
import { QuestionValue } from '../question-bank/selection';
import { createPublicGameEvent, GameEvent, GameEventPayload } from './events';
import { clueBody, clueCallout, estimatedSpeechMs } from '../host/speech-text';
import { CALLOUT_VOICE } from '../host/hosts';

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
  /** A short result moment after a clue is answered or times out; player actions wait until it ends. */
  interlude?: QuickInterlude;
  /** A voiced host is on: timers leave room for the intro, clue readings and reactions. */
  hostPacing?: boolean;
  /** The host never reads clues (a recorded host): buzzing opens as soon as a clue appears. */
  hostSkipsClues?: boolean;
  /** With a voiced host, buzzing on the active clue opens once the host finishes calling out its category and value. */
  buzzOpensAt?: number;
}

export interface QuickInterlude {
  outcome: 'correct' | 'incorrect' | 'unanswered';
  /** What follows the moment: a steal window, the board, or the final results. */
  next: 'steal' | 'board' | 'end';
  value: QuestionValue;
  until: number;
  playerId?: string;
  playerName?: string;
  /** Points the player gained or lost on this clue. */
  scoreDelta?: number;
  /** Only present once the clue is resolved, so a steal is never spoiled. */
  answer?: string;
}

export const INTERLUDE_MS = { correct: 4000, steal: 3000, resolved: 4500 } as const;

export const HOST_PACING = {
  /** The first pick timer waits this long so the host's welcome isn't talked over. */
  introMs: 9000,
  /** A recorded host's welcome is a single short line. */
  recordedIntroMs: 3000,
  /** Extra result-moment time for the host's reaction. */
  interludeExtraMs: 1000,
  /** Longest clue reading the buzz timer waits for. */
  maxReadMs: 14000,
  /** Breath between the category callout and the clue, so the clue never starts on top of it. */
  calloutGapMs: 300,
  /**
   * The TV opens buzzing when the callout audio actually ends; this slack on the estimate is only the
   * fallback for a display that never reports (closed tab, stalled audio).
   */
  calloutFallbackMs: 2500,
} as const;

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

/**
 * Turns on host pacing for a session that just started at `now`. A host that skips clues (recorded) only
 * needs room for its short welcome and reactions; buzzing never waits on it.
 */
export function withHostPacing(session: QuickSession, now: number, timing: Timing, readsClues = true): QuickSession {
  const introMs = readsClues ? HOST_PACING.introMs : HOST_PACING.recordedIntroMs;
  return {
    ...session, hostPacing: true, ...(readsClues ? {} : { hostSkipsClues: true }),
    deadline: deadline(session.game, now + introMs, timing),
  };
}

/**
 * How long the host takes to call out the active clue's category and value (buzzing opens after it),
 * then to read the clue itself (the buzz timer starts after that).
 */
export function hostClueTiming(game: QuickGame): { calloutMs: number; readMs: number } {
  const category = game.board.find(item => item.slug === game.active?.categorySlug);
  const question = category?.questions.find(item => item.value === game.active?.value);
  if (!category || !question) return { calloutMs: 0, readMs: 0 };
  return {
    calloutMs: estimatedSpeechMs(clueCallout(category.name, question.value), CALLOUT_VOICE.msPerCharacter / CALLOUT_VOICE.playbackRate)
      + HOST_PACING.calloutGapMs + HOST_PACING.calloutFallbackMs,
    readMs: Math.min(estimatedSpeechMs(clueBody(question.clue)), HOST_PACING.maxReadMs),
  };
}

/**
 * The display reports that the host finished calling out the given clue: buzzing opens now and the buzz
 * timer restarts after the clue reading. Returns null when there's nothing to open (stale or already open).
 */
export function openQuickBuzzer(
  session: QuickSession, categorySlug: string, value: QuestionValue, now: number, timing: Timing,
): QuickSession | null {
  timing = session.timing ?? timing;
  validateTiming(now, timing);
  const { game } = session;
  if (!session.hostPacing || session.buzzOpensAt === undefined || now >= session.buzzOpensAt ||
      game.phase !== 'buzzing' || game.failedPlayerIds.length ||
      game.active?.categorySlug !== categorySlug || game.active.value !== value) return null;
  return {
    ...session, revision: session.revision + 1, buzzOpensAt: now,
    deadline: deadline(game, now + hostClueTiming(game).readMs, timing),
  };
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
  let answeredCorrectly = false;
  if (action.type !== 'expire' && session.deadline !== null && now >= session.deadline) {
    throw new Error('Game deadline expired');
  }
  if ((action.type === 'select' || action.type === 'buzz' || action.type === 'answer') &&
      session.interlude && now < session.interlude.until) {
    throw new Error('Wait for the next clue');
  }
  if (action.type === 'buzz' && session.buzzOpensAt !== undefined && now < session.buzzOpensAt) {
    throw new Error('Wait for the clue');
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
      answeredCorrectly = result.correct;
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
  const presence = action.type === 'disconnect' || action.type === 'reconnect';
  const interlude = presence ? session.interlude
    : resultInterlude(before, game, action, answeredCorrectly, now, session.hostPacing ? HOST_PACING.interludeExtraMs : 0);
  // Timers for whatever follows a result moment start once it ends, or once the host has read a new clue.
  const reading = session.hostPacing && !session.hostSkipsClues && !before.active && game.active ? hostClueTiming(game) : null;
  const buzzOpensAt = reading ? now + reading.calloutMs : game.active ? session.buzzOpensAt : undefined;
  const start = interlude ? Math.max(now, interlude.until) : reading ? now + reading.calloutMs + reading.readMs : now;
  const rest = { ...session };
  delete rest.interlude;
  delete rest.buzzOpensAt;
  return {
    session: {
      ...rest, game, revision: session.revision + 1, eventSequence: sequence, eventStreamId: session.eventStreamId,
      deadline: phaseChanged ? deadline(game, start, timing) : session.deadline,
      ...(interlude ? { interlude } : {}),
      ...(buzzOpensAt !== undefined ? { buzzOpensAt } : {}),
    },
    events: published,
  };
}

function resultInterlude(
  before: QuickGame, game: QuickGame, action: QuickAction, correct: boolean, now: number, extraMs = 0,
): QuickInterlude | undefined {
  if (!before.active || (action.type !== 'answer' && action.type !== 'expire')) return undefined;
  if (action.type === 'expire' && before.phase === 'choosing') return undefined;
  const playerId = action.type === 'answer' ? action.playerId : before.phase === 'answering' ? before.buzzedPlayerId : null;
  const resolved = !game.active;
  const outcome: QuickInterlude['outcome'] = correct ? 'correct' : playerId ? 'incorrect' : 'unanswered';
  const next: QuickInterlude['next'] = !resolved ? 'steal' : game.phase === 'ended' ? 'end' : 'board';
  const player = playerId ? game.players.find(item => item.id === playerId) : undefined;
  const previous = playerId ? before.players.find(item => item.id === playerId) : undefined;
  const duration = outcome === 'correct' ? INTERLUDE_MS.correct : resolved ? INTERLUDE_MS.resolved : INTERLUDE_MS.steal;
  return {
    outcome, next, value: before.active.value, until: now + duration + extraMs,
    ...(player ? { playerId: player.id, playerName: player.name } : {}),
    ...(player && previous ? { scoreDelta: player.score - previous.score } : {}),
    ...(resolved && game.revealedAnswer !== null ? { answer: game.revealedAnswer } : {}),
  };
}
