import { LibraryMoment } from './hosts';
import { plainSpeech } from './speech-text';

/** One playable clip: site-relative URL and its length, so the TV can schedule around it. */
export interface Cue {
  url: string;
  ms: number;
}

/**
 * Everything the TV needs to voice one game, keyed so it can pick lines locally per event.
 * Stored as the room's `HOST` item; renders are added to it as they finish.
 */
export interface CueSheet {
  host: string;
  /** Matches the session's event stream, so a sheet from an earlier game in the same room is ignored. */
  streamId: string;
  status: 'preparing' | 'ready';
  library: Partial<Record<LibraryMoment, Cue[]>>;
  intro?: Cue;
  /** Player name → name-specific lines; missing names fall back to library lines. */
  names: Record<string, { pick?: Cue[]; winner?: Cue }>;
  /** Clue key → the quick "Category, for $X" said before the clue; absent on sheets from before callouts existed. */
  callouts: Record<string, Cue>;
  /** Clue key (see `clueKey`) → the host reading the clue. Keyed like the TV's board, so question ids stay server-side. */
  clues: Record<string, Cue>;
  /** Clue key → a pun spoken after a correct answer. */
  puns: Record<string, Cue>;
  /** Clue key → "It was …", rendered on demand once the clue is resolved. */
  reveals: Record<string, Cue>;
  characters: number;
}

export function clueKey(categorySlug: string, value: number): string {
  return `${categorySlug}:${value}`;
}

export const NAME_TEMPLATES = {
  pick: [
    '{name}... the board is yours.',
    'Alright {name}, pick a category.',
    '[sarcastic] {name}. You\'re up. No pressure.',
  ],
  winner: ['[excited] And your champion... {name}!'],
} as const;

export function nameLine(template: string, name: string): string {
  return template.replace('{name}', plainSpeech(name, 32));
}

const REVEAL_LEADS = ['It was...', 'The answer was...', 'We were looking for...', 'That would be...', 'The correct answer...'];

/** The lead varies by clue (stable per clue, so the rendered clip is reusable). */
export function revealLine(answer: string, seed = ''): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `${REVEAL_LEADS[hash % REVEAL_LEADS.length]} ${plainSpeech(answer, 120)}.`;
}
