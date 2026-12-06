import { VoiceSettings } from './elevenlabs';

/** One voiced host persona. Every field the script writer, renderer and setup screen need lives here. */
export interface HostPersona {
  id: string;
  name: string;
  /** Shown on the setup card. */
  blurb: string;
  voiceId: string;
  modelId: string;
  settings: VoiceSettings;
  /** Style guide handed to the text model that writes this host's lines. */
  style: string;
  /** ElevenLabs v4 audio tags this voice performs well; anything else is stripped. */
  tags: readonly string[];
}

export const HOSTS: Record<string, HostPersona> = {
  chris: {
    id: 'chris',
    name: 'Chris',
    blurb: 'Dry, sarcastic, and unimpressed by easy misses. Roasts wrong answers, hypes big wins.',
    voiceId: '3An3lZJSHGg4wP3d48sQ',
    modelId: 'eleven_v4_turbo',
    settings: { stability: 0.5, similarity_boost: 0.8 },
    style: 'Dry, deadpan, sarcastic game show host. Roasts wrong answers with playful, never cruel, teasing. ' +
      'Genuinely hypes big wins. Short punchy sentences, casual American English, no profanity, ' +
      'never insults anyone\'s appearance, identity or intelligence in a mean-spirited way.',
    tags: ['laughs', 'chuckles', 'sighs', 'exhales', 'sarcastic', 'excited', 'curious', 'mischievously',
      'whispers', 'dismissive', 'impressed'],
  },
};

/**
 * The quick "Category, for $X" line before each clue. Flash honours `speed` (v4 doesn't) and costs half
 * as much, so the callout is short; `msPerCharacter` was measured on Flash at this speed.
 */
export const CALLOUT_VOICE = { modelId: 'eleven_flash_v2_5', speed: 1.15, msPerCharacter: 42 } as const;

/** The persona with its voice switched to the fast callout model. */
export function calloutPersona(persona: HostPersona): HostPersona {
  return { ...persona, modelId: CALLOUT_VOICE.modelId, settings: { ...persona.settings, speed: CALLOUT_VOICE.speed } };
}

export type HostChoice = string;
export const NO_HOST = 'none';

export function isHostChoice(value: unknown): value is HostChoice {
  return value === NO_HOST || (typeof value === 'string' && Object.prototype.hasOwnProperty.call(HOSTS, value));
}

export function hostPersona(choice: HostChoice | undefined): HostPersona | undefined {
  return choice && choice !== NO_HOST ? HOSTS[choice] : undefined;
}

/**
 * Moments the reusable line library covers. Lines for these never name a player or reveal an answer,
 * so one rendered clip works in any game.
 */
export const LIBRARY_MOMENTS = {
  welcome: 'Opening line as the game begins, before categories are announced.',
  pick_generic: 'Prompting whoever has control to pick the next clue (no name).',
  correct_low: 'A player got a $200 or $400 clue right. Mild, a little sarcastic: it was an easy one.',
  correct_mid: 'A player got a $600 clue right. Approving.',
  correct_high: 'A player got an $800 or $1000 clue right. Big hype.',
  wrong_steal: 'A player answered wrong and others can now buzz in to steal. Tease, then invite a steal. Never hint at the answer.',
  wrong_easy: 'A player answered a $200 or $400 clue wrong. Roast them: that was supposed to be the easy one.',
  wrong_resolved: 'A player answered wrong and the clue is now over. A short sympathetic-but-sarcastic groan.',
  nobody: 'Nobody buzzed in or answered before time ran out. Dry disappointment at the whole room.',
  steal: 'A player stole the points after someone else got it wrong. Hype the steal.',
  final_close: 'The game just ended and the top scores were close. Tension and respect.',
  final_blowout: 'The game just ended in a blowout. Tease the losers.',
} as const;

export type LibraryMoment = keyof typeof LIBRARY_MOMENTS;
export const LIBRARY_MOMENT_IDS = Object.keys(LIBRARY_MOMENTS) as LibraryMoment[];
