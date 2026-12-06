import { Timing } from './quick-session';
import { QUICK_TIMING } from './quick-timing';
import { Difficulty, DIFFICULTIES } from '../question-bank/selection';
import { HostChoice, isHostChoice } from '../host/hosts';

export interface QuickSettings {
  buzzSeconds: number;
  answerSeconds: number;
  stealSeconds: number;
  wrongAnswerPenalty: boolean;
  /** Generated boards only; rooms created before this setting default to party. */
  difficulty?: Difficulty;
  /** Voiced host persona, or 'none'; rooms created before hosts existed have no host. */
  host?: HostChoice;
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
  const hasDifficulty = 'difficulty' in input;
  const hasHost = 'host' in input;
  if (keys.length !== 4 + Number(hasDifficulty) + Number(hasHost) ||
      !keys.every(key => key in LIMITS || key === 'wrongAnswerPenalty' || key === 'difficulty' || key === 'host')) {
    throw new Error('Invalid quick game settings');
  }
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const seconds = input[key];
    if (!Number.isSafeInteger(seconds) || (seconds as number) < min || (seconds as number) > max) {
      throw new Error('Invalid quick game settings');
    }
  }
  if (typeof input.wrongAnswerPenalty !== 'boolean') throw new Error('Invalid quick game settings');
  if (hasDifficulty && !DIFFICULTIES.includes(input.difficulty as Difficulty)) throw new Error('Invalid quick game settings');
  if (hasHost && !isHostChoice(input.host)) throw new Error('Invalid quick game settings');
  return {
    buzzSeconds: input.buzzSeconds as number,
    answerSeconds: input.answerSeconds as number,
    stealSeconds: input.stealSeconds as number,
    wrongAnswerPenalty: input.wrongAnswerPenalty,
    ...(hasDifficulty ? { difficulty: input.difficulty as Difficulty } : {}),
    ...(hasHost ? { host: input.host as HostChoice } : {}),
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
