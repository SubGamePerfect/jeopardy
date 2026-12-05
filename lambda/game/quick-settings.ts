import { Timing } from './quick-session';
import { QUICK_TIMING } from './quick-timing';
import { Difficulty, DIFFICULTIES } from '../question-bank/selection';

export interface QuickSettings {
  buzzSeconds: number;
  answerSeconds: number;
  stealSeconds: number;
  wrongAnswerPenalty: boolean;
  /** Generated boards only; rooms created before this setting default to party. */
  difficulty?: Difficulty;
}

const LIMITS = {
  buzzSeconds: [5, 120],
  answerSeconds: [5, 120],
  stealSeconds: [5, 60],
} as const;

export function parseQuickSettings(value: unknown): QuickSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid quick game settings');
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  const optional = 'difficulty' in input ? 1 : 0;
  if (keys.length !== 4 + optional || !keys.every(key => key in LIMITS || key === 'wrongAnswerPenalty' || key === 'difficulty')) {
    throw new Error('Invalid quick game settings');
  }
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const seconds = input[key];
    if (!Number.isSafeInteger(seconds) || (seconds as number) < min || (seconds as number) > max) {
      throw new Error('Invalid quick game settings');
    }
  }
  if (typeof input.wrongAnswerPenalty !== 'boolean') throw new Error('Invalid quick game settings');
  if (optional && !DIFFICULTIES.includes(input.difficulty as Difficulty)) throw new Error('Invalid quick game settings');
  return {
    buzzSeconds: input.buzzSeconds as number,
    answerSeconds: input.answerSeconds as number,
    stealSeconds: input.stealSeconds as number,
    wrongAnswerPenalty: input.wrongAnswerPenalty,
    ...(optional ? { difficulty: input.difficulty as Difficulty } : {}),
  };
}

export function quickSettingsTiming(settings: QuickSettings): Timing {
  return {
    chooseMs: QUICK_TIMING.chooseMs,
    buzzMs: settings.buzzSeconds * 1000,
    answerMs: settings.answerSeconds * 1000,
    stealMs: settings.stealSeconds * 1000,
  };
}
