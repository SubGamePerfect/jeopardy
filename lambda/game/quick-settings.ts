import { Timing } from './quick-session';
import { QUICK_TIMING } from './quick-timing';

export interface QuickSettings {
  buzzSeconds: number;
  answerSeconds: number;
  stealSeconds: number;
  wrongAnswerPenalty: boolean;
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
  if (keys.length !== 4 || !keys.every(key => key in LIMITS || key === 'wrongAnswerPenalty')) {
    throw new Error('Invalid quick game settings');
  }
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const seconds = input[key];
    if (!Number.isSafeInteger(seconds) || (seconds as number) < min || (seconds as number) > max) {
      throw new Error('Invalid quick game settings');
    }
  }
  if (typeof input.wrongAnswerPenalty !== 'boolean') throw new Error('Invalid quick game settings');
  return {
    buzzSeconds: input.buzzSeconds as number,
    answerSeconds: input.answerSeconds as number,
    stealSeconds: input.stealSeconds as number,
    wrongAnswerPenalty: input.wrongAnswerPenalty,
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
