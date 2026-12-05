import { randomInt } from 'crypto';
import { matchesAnswer } from './answers';
import { QuestionValue, QUESTION_VALUES } from '../question-bank/selection';

export interface QuickQuestion {
  id: string;
  revision?: string;
  value: QuestionValue;
  clue: string;
  answer: string;
  aliases: string[];
}

export interface QuickCategory {
  name: string;
  slug: string;
  questions: QuickQuestion[];
}

export interface QuickPlayer {
  id: string;
  name: string;
  score: number;
  connected: boolean;
}

export interface QuickGame {
  phase: 'choosing' | 'buzzing' | 'answering' | 'ended';
  board: QuickCategory[];
  players: QuickPlayer[];
  chooserId: string | null;
  active: { categorySlug: string; value: QuestionValue } | null;
  buzzedPlayerId: string | null;
  failedPlayerIds: string[];
  usedQuestionIds: string[];
  revealedAnswer: string | null;
}

export type ChooseRandom = (upperExclusive: number) => number;

function randomPlayer(players: readonly QuickPlayer[], random: ChooseRandom): string | null {
  const connected = players.filter(player => player.connected);
  if (!connected.length) return null;
  const index = random(connected.length);
  if (!Number.isInteger(index) || index < 0 || index >= connected.length) throw new Error('Invalid random player index');
  return connected[index].id;
}

function player(game: QuickGame, playerId: string): QuickPlayer {
  const found = game.players.find(item => item.id === playerId && item.connected);
  if (!found) throw new Error('Player is not connected');
  return found;
}

export function activeQuestion(game: QuickGame): QuickQuestion {
  const category = game.board.find(item => item.slug === game.active?.categorySlug);
  const question = category?.questions.find(item => item.value === game.active?.value);
  if (!question) throw new Error('Active question not found');
  return question;
}

export function startQuickGame(
  board: QuickCategory[], players: QuickPlayer[], random: ChooseRandom = randomInt, source: 'bank' | 'set' = 'bank',
): QuickGame {
  if ((source === 'bank' ? board.length !== 5 : board.length < 1 || board.length > 6) ||
      new Set(board.map(category => category.slug)).size !== board.length ||
      board.some(category => !category.name.trim() || !category.slug.trim() ||
        category.questions.length !== 5 || QUESTION_VALUES.some(value => !category.questions.some(question => question.value === value)))) {
    throw new Error(source === 'bank' ? 'Quick games require five distinct complete categories' : 'Saved games require 1 to 6 distinct complete categories');
  }
  const questions = board.flatMap(category => category.questions);
  if (new Set(questions.map(question => question.id)).size !== board.length * 5 ||
      questions.some(question => !question.id.trim() || !question.clue.trim() || !question.answer.trim())) {
    throw new Error(source === 'bank' ? 'Quick games require 25 distinct complete questions' : 'Saved games require distinct complete questions');
  }
  if (new Set(players.map(item => item.id)).size !== players.length ||
      players.some(item => !item.id.trim() || !item.name.trim() || !Number.isFinite(item.score))) {
    throw new Error('Invalid players');
  }
  const chooserId = randomPlayer(players, random);
  if (!chooserId) throw new Error('At least one connected player is required');
  return {
    phase: 'choosing',
    board: board.map(category => ({ ...category, questions: category.questions.map(question => ({ ...question, aliases: [...question.aliases] })) })),
    players: players.map(item => ({ ...item })),
    chooserId, active: null, buzzedPlayerId: null, failedPlayerIds: [], usedQuestionIds: [], revealedAnswer: null,
  };
}

export function selectQuickQuestion(game: QuickGame, playerId: string, categorySlug: string, value: QuestionValue): QuickGame {
  if (game.phase !== 'choosing' || game.chooserId !== playerId) throw new Error('Player cannot select a question');
  player(game, playerId);
  const question = game.board.find(category => category.slug === categorySlug)?.questions.find(item => item.value === value);
  if (!question || game.usedQuestionIds.includes(question.id)) throw new Error('Question is unavailable');
  return { ...game, phase: 'buzzing', active: { categorySlug, value }, failedPlayerIds: [], buzzedPlayerId: null, revealedAnswer: null };
}

export function buzzQuickGame(game: QuickGame, playerId: string): QuickGame {
  if (game.phase !== 'buzzing' || game.failedPlayerIds.includes(playerId)) throw new Error('Player cannot buzz');
  player(game, playerId);
  return { ...game, phase: 'answering', buzzedPlayerId: playerId };
}

function resolve(game: QuickGame, winnerId: string | null, random: ChooseRandom): QuickGame {
  const question = activeQuestion(game);
  const usedQuestionIds = [...game.usedQuestionIds, question.id];
  const ended = usedQuestionIds.length === game.board.reduce((count, category) => count + category.questions.length, 0);
  return {
    ...game, phase: ended ? 'ended' : 'choosing',
    chooserId: ended ? null : winnerId ?? randomPlayer(game.players, random),
    usedQuestionIds, active: null, buzzedPlayerId: null, failedPlayerIds: [], revealedAnswer: question.answer,
  };
}

function rejectAnswer(game: QuickGame, playerId: string, random: ChooseRandom, penalty: boolean): QuickGame {
  const question = activeQuestion(game);
  const failedPlayerIds = [...game.failedPlayerIds, playerId];
  const players = game.players.map(item => item.id === playerId && penalty ? { ...item, score: item.score - question.value } : item);
  const updated = { ...game, players, failedPlayerIds, buzzedPlayerId: null };
  if (players.some(item => item.connected && !failedPlayerIds.includes(item.id))) {
    return { ...updated, phase: 'buzzing' };
  }
  return resolve(updated, null, random);
}

export function submitQuickAnswer(
  game: QuickGame, playerId: string, answer: string,
  options: { random?: ChooseRandom; wrongAnswerPenalty?: boolean; verdict?: boolean } = {},
): { game: QuickGame; correct: boolean } {
  if (game.phase !== 'answering' || game.buzzedPlayerId !== playerId) throw new Error('Player cannot answer');
  player(game, playerId);
  if (!answer.trim()) throw new Error('Answer is required');
  const question = activeQuestion(game);
  const random = options.random ?? randomInt;
  const correct = options.verdict ?? matchesAnswer(answer, question.answer, question.aliases);
  if (!correct) return { game: rejectAnswer(game, playerId, random, options.wrongAnswerPenalty ?? true), correct };
  const players = game.players.map(item => item.id === playerId ? { ...item, score: item.score + question.value } : item);
  return { game: resolve({ ...game, players }, playerId, random), correct };
}

export function expireQuickQuestion(game: QuickGame, random: ChooseRandom = randomInt, penalty = true): QuickGame {
  if (game.phase === 'answering' && game.buzzedPlayerId) return rejectAnswer(game, game.buzzedPlayerId, random, penalty);
  if (game.phase === 'buzzing') return resolve(game, null, random);
  throw new Error('No question timer is active');
}

export function setQuickPlayerConnected(
  game: QuickGame, playerId: string, connected: boolean, random: ChooseRandom = randomInt,
): QuickGame {
  if (!game.players.some(item => item.id === playerId)) throw new Error('Player not found');
  const updated = {
    ...game,
    players: game.players.map(item => item.id === playerId ? { ...item, connected } : item),
  };
  if (!connected && updated.phase === 'answering' && updated.buzzedPlayerId === playerId) {
    return rejectAnswer(updated, playerId, random, false);
  }
  if (updated.phase === 'choosing' && (!updated.chooserId ||
      !updated.players.some(item => item.id === updated.chooserId && item.connected))) {
    return { ...updated, chooserId: randomPlayer(updated.players, random) };
  }
  return updated;
}

export function quickGamePublicState(game: QuickGame) {
  const active = game.active ? activeQuestion(game) : null;
  return {
    phase: game.phase,
    board: game.board.map(category => ({
      name: category.name, slug: category.slug,
      questions: category.questions.map(question => ({ value: question.value, used: game.usedQuestionIds.includes(question.id) })),
    })),
    players: game.players.map(({ id, name, score, connected }) => ({ id, name, score, connected })),
    chooserId: game.chooserId,
    active: active ? { ...game.active, clue: active.clue } : null,
    buzzedPlayerId: game.buzzedPlayerId,
    failedPlayerIds: [...game.failedPlayerIds],
    revealedAnswer: game.revealedAnswer,
  };
}
