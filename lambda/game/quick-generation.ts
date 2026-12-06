import { randomInt } from 'crypto';
import { BoardBank, prepareBoard } from '../question-bank/prepare-board';
import { Difficulty } from '../question-bank/selection';
import { GameEvent } from './events';
import { QuickCategory, QuickPlayer, startQuickGame } from './quick-game';
import { QuickSession, startQuickSession, Timing } from './quick-session';

export interface QuickParticipant {
  player: QuickPlayer;
  historyId: string;
}

export type QuickBank = BoardBank;

export interface PreparedQuickGame {
  session: QuickSession;
  events: GameEvent[];
  bankVersion: string | null;
  questionIds: string[];
  historyIds: string[];
  repeatedParticipantHistory: boolean;
}

export async function prepareQuickGame(
  bank: QuickBank,
  roomCode: string,
  participants: readonly QuickParticipant[],
  now: number,
  timing: Timing,
  random: (upperExclusive: number) => number = randomInt,
  difficulty: Difficulty = 'party',
): Promise<PreparedQuickGame> {
  if (!roomCode.trim() || !participants.length ||
      participants.some(({ player, historyId }) => !player.connected || !historyId.trim()) ||
      new Set(participants.map(({ player }) => player.id)).size !== participants.length) {
    throw new Error('Invalid quick game participants');
  }
  const historyIds = [...new Set(participants.map(({ historyId }) => historyId))];
  const { board, bankVersion } = await prepareBoard(bank, historyIds, random, { difficulty });
  const quickBoard: QuickCategory[] = board.categories.map(({ category, selected }) => ({
    name: category.name,
    slug: category.slug,
    questions: selected.map(({ value, question }) => ({
      id: question.id, revision: question.revision, value, clue: question.clue, answer: question.answer, aliases: [...question.aliases],
    })),
  }));
  const game = startQuickGame(quickBoard, participants.map(({ player }) => player), random);
  const started = startQuickSession(roomCode, game, now, timing);
  return {
    ...started,
    bankVersion,
    questionIds: board.categories.flatMap(category => category.selected.map(candidate => candidate.question.id)),
    historyIds,
    repeatedParticipantHistory: board.repeatedParticipantHistory,
  };
}
