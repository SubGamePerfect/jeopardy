/** Text shaping for spoken host lines: safe for TTS, numbers spelled out, tags whitelisted. */

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

export function numberWords(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0 || value > 999_999) return String(value);
  if (value < 20) return ONES[value];
  if (value < 100) return TENS[Math.floor(value / 10)] + (value % 10 ? `-${ONES[value % 10]}` : '');
  if (value < 1000) {
    return `${ONES[Math.floor(value / 100)]} hundred${value % 100 ? ` ${numberWords(value % 100)}` : ''}`;
  }
  return `${numberWords(Math.floor(value / 1000))} thousand${value % 1000 ? ` ${numberWords(value % 1000)}` : ''}`;
}

export function dollarWords(value: number): string {
  return `${numberWords(value)} dollar${value === 1 ? '' : 's'}`;
}

/**
 * Removes anything that could be read as an audio tag or markup, so user-written clues and names can't steer the voice.
 */
export function plainSpeech(text: string, maxLength = 400): string {
  return text.replace(/[[\]{}<>]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/** Keeps only whitelisted `[tag]`s, spells out `$` amounts and tidies whitespace in a model-written line. */
export function shapeLine(text: string, allowedTags: readonly string[]): string {
  const allowed = new Set(allowedTags.map(tag => tag.toLowerCase()));
  const shaped = text
    .replace(/\[([^\]]{1,30})\]/g, (_, tag: string) => allowed.has(tag.trim().toLowerCase()) ? `[${tag.trim().toLowerCase()}]` : ' ')
    .replace(/[{}<>*_#`]/g, ' ')
    .replace(/\$\s?(\d{1,3}(?:,\d{3})*|\d+)(?!\.\d)/g, (_, digits: string) => dollarWords(Number(digits.replace(/,/g, ''))))
    .replace(/\s+/g, ' ')
    .trim();
  // A tag only colours the words after it, so one left at the very end would be silent.
  const trailing = /^(.*\S)\s*(\[[a-z ]+\])[\s.!?]*$/.exec(shaped);
  if (!trailing) return shaped;
  return /\[[a-z ]+\]/.test(trailing[1]) ? trailing[1] : `${trailing[2]} ${trailing[1]}`;
}

/** Words a listener hears, ignoring audio tags. */
export function spokenWords(text: string): number {
  return text.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).filter(Boolean).length;
}

/** Said quickly while the TV shows the category and value; buzzing opens when the clue itself starts. */
export function clueCallout(category: string, value: number): string {
  return `${plainSpeech(category, 80)}, for ${numberWords(value)}.`;
}

export function clueBody(clue: string): string {
  return plainSpeech(clue, 400);
}

/** Measured on the probe clips: about 68 ms of audio per spoken character. */
const MS_PER_CHARACTER = 68;

export function estimatedSpeechMs(text: string, msPerCharacter = MS_PER_CHARACTER): number {
  return Math.round(text.replace(/\[[^\]]*\]/g, '').length * msPerCharacter);
}
