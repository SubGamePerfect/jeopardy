/**
 * Pure steps of the recorded-host pipeline (bin/recorded-host.ts): cutting a voice-line compilation into
 * single lines, checking the cuts, and choosing the lines each moment uses.
 */

export interface Span {
  start: number;
  end: number;
}

export interface Clip extends Span {
  id: number;
  text: string;
}

export const SEGMENT_RULES = {
  /**
   * The compilation separates lines with near-digital silence (below −70 dB) of 0.40–0.60 s. Pauses inside a
   * line ("ya… sure") carry room tone or are shorter, so only gaps at least this long cut.
   */
  separatorS: 0.395,
  /**
   * A few in-line pauses are longer than `separatorS`. Gaps below this are where they fall (out-of-order rate
   * 60–75% versus ~25% at ordinary separators), so an out-of-order clip this close to the previous one is
   * the rest of that line.
   */
  fragmentGapS: 0.45,
  /** Sound shorter than this between separators is a click, not a line. */
  minClipS: 0.12,
  /** Brevity is the joke; longer lines are skipped. */
  maxClipS: 6,
  /** Separator silence kept on each side so a clip never starts or stops abruptly. */
  padS: 0.08,
} as const;

/** Reads ffmpeg `silencedetect` output. */
export function parseSilences(log: string): Span[] {
  const silences: Span[] = [];
  let start: number | undefined;
  for (const line of log.split('\n')) {
    const opened = /silence_start: (-?[\d.]+)/.exec(line);
    if (opened) start = Math.max(0, Number(opened[1]));
    const closed = /silence_end: ([\d.]+)/.exec(line);
    if (closed && start !== undefined) {
      silences.push({ start, end: Number(closed[1]) });
      start = undefined;
    }
  }
  return silences;
}

/** Sound between separators. Shorter silences are left inside the clip, so a paused line stays whole. */
export function splitOnSeparators(silences: Span[], durationS: number, separatorS: number = SEGMENT_RULES.separatorS): Span[] {
  const spans: Span[] = [];
  let from = 0;
  for (const silence of silences) {
    if (silence.end - silence.start < separatorS) continue;
    if (silence.start - from >= SEGMENT_RULES.minClipS) spans.push({ start: from, end: silence.start });
    from = silence.end;
  }
  if (durationS - from >= SEGMENT_RULES.minClipS) spans.push({ start: from, end: durationS });
  return spans;
}

export interface Batch {
  clipIds: number[];
  /** Where each clip starts inside the batch audio, in seconds. */
  offsets: number[];
  durationS: number;
}

/**
 * Packs clips into short batches with long digital silence between them, so one transcription pass covers
 * many clips and every word lands unambiguously in one clip.
 */
export function packBatches(clips: Span[], maxS = 28, spacerS = 1.5): Batch[] {
  const batches: Batch[] = [];
  let current: Batch = { clipIds: [], offsets: [], durationS: 0 };
  clips.forEach((clip, id) => {
    const length = clip.end - clip.start;
    if (current.clipIds.length && current.durationS + length > maxS) {
      batches.push(current);
      current = { clipIds: [], offsets: [], durationS: 0 };
    }
    current.clipIds.push(id);
    current.offsets.push(current.durationS);
    current.durationS += length + spacerS;
  });
  if (current.clipIds.length) batches.push(current);
  return batches;
}

export interface Token {
  /** Seconds from the start of the batch audio. */
  from: number;
  to: number;
  text: string;
}

/** Text per clip in a batch: each token goes to the clip its midpoint falls in (spacers widen the clip window). */
export function attributeTokens(batch: Batch, lengths: number[], tokens: Token[], spacerS = 1.5): string[] {
  const texts = batch.clipIds.map(() => '');
  for (const token of tokens) {
    if (/^\[_/.test(token.text)) continue;
    const middle = (token.from + token.to) / 2;
    const index = batch.offsets.findIndex((offset, i) =>
      middle >= offset - spacerS / 2 && middle < offset + lengths[i] + spacerS / 2);
    if (index >= 0) texts[index] += token.text;
  }
  return texts.map(text => text.replace(/\s+/g, ' ').trim());
}

/** Spoken words only: no "*sighs*", "[MUSIC]" or "(laughs)". */
export function spokenText(text: string): string {
  return text.replace(/\*[^*]*\*|\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/^["'\s.,!?…]+|["'\s]+$/g, '').replace(/\s+/g, ' ').trim();
}

/** The compilation is sorted by line text; this is the key it sorts on, tolerant of Whisper's spelling. */
export function orderKey(text: string): string {
  return spokenText(text).toLowerCase()
    .replace(/\ball right\b/g, 'alright')
    .replace(/\bok\b/g, 'okay')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Marks the longest non-decreasing run of keys; the rest are out of alphabetical order. */
export function inOrder(keys: string[]): boolean[] {
  const tails: number[] = [];
  const previous: number[] = new Array(keys.length).fill(-1);
  keys.forEach((key, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (keys[tails[middle]] <= key) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const result = new Array(keys.length).fill(false);
  for (let index = tails.length ? tails[tails.length - 1] : -1; index >= 0; index = previous[index]) result[index] = true;
  return result;
}

/**
 * Rejoins lines cut at a long internal pause. The compilation is (loosely) sorted by line text, so the second
 * half of a cut line breaks that order ("Alright!" then "Now pay attention, or you're next" inside the
 * "Alright…" run); when it also follows closely, it is merged back so the line plays whole, pause included.
 */
export function joinFragments(clips: Clip[], maxClipS: number = SEGMENT_RULES.maxClipS): Clip[] {
  const spoken = clips.filter(clip => orderKey(clip.text));
  const ordered = inOrder(spoken.map(clip => orderKey(clip.text).split(' ').slice(0, 3).join(' ')));
  const lines: Clip[] = [];
  spoken.forEach((clip, index) => {
    const previous = lines[lines.length - 1];
    if (previous && !ordered[index] && clip.start - previous.end < SEGMENT_RULES.fragmentGapS) {
      lines[lines.length - 1] = { ...previous, end: clip.end, text: `${previous.text} ${spokenText(clip.text)}` };
    } else {
      lines.push(clip);
    }
  });
  return lines.filter(clip => clip.end - clip.start <= maxClipS);
}

/** One clip per distinct wording; the shortest take wins. */
export function dedupe(clips: Clip[]): Clip[] {
  const best = new Map<string, Clip>();
  for (const clip of clips) {
    const key = orderKey(clip.text);
    const kept = best.get(key);
    if (!kept || clip.end - clip.start < kept.end - kept.start) best.set(key, clip);
  }
  return clips.filter(clip => best.get(orderKey(clip.text)) === clip);
}

export interface Classified {
  clip: Clip;
  moment: string;
  /** How sure the classifier is that the line fits the moment. */
  fit: number;
}

/** Lines of at least `words` words are "long"; `share` of each moment's slots is held for the best of them. */
export const LONG_LINES = { words: 5, share: 0.25 } as const;

/** Words that can tie a line to the listener's gender; only lines with one get the (paid) gender check. */
export const GENDERED_WORDS = new RegExp('\\b(' + [
  'girls?', 'lady', 'ladies', 'she', 'she\'s', 'her', 'hers', 'herself', 'woman', 'women', 'ma\'am', 'miss', 'sis', 'sister',
  'queen', 'princess', 'mama', 'babe', 'baby', 'sweetheart', 'honey', 'he', 'he\'s', 'him', 'his', 'himself', 'man', 'men',
  'guy', 'boys?', 'dude', 'bro', 'brother', 'buddy', 'sir', 'king', 'son', 'pal', 'fella', 'homie',
].join('|') + ')\\b', 'i');

const wordCount = (clip: Clip) => spokenText(clip.text).split(' ').filter(Boolean).length;

/**
 * The best-fitting lines per moment, shortest first among equally good fits (same fit to one decimal). Brevity
 * would otherwise crowd out every longer line, so a share of the slots goes to the best long lines first.
 */
export function pickPerMoment(
  classified: Classified[], caps: Record<string, number>, minFit: number, long: { words: number; share: number } = LONG_LINES,
): Record<string, Clip[]> {
  const picked: Record<string, Clip[]> = {};
  for (const moment of Object.keys(caps)) {
    const ranked = classified
      .filter(item => item.moment === moment && item.fit >= minFit)
      .sort((a, b) => Math.round(b.fit * 10) - Math.round(a.fit * 10) || (a.clip.end - a.clip.start) - (b.clip.end - b.clip.start));
    const reserved = ranked.filter(item => wordCount(item.clip) >= long.words).slice(0, Math.round(caps[moment] * long.share));
    const rest = ranked.filter(item => !reserved.includes(item)).slice(0, caps[moment] - reserved.length);
    picked[moment] = ranked.filter(item => reserved.includes(item) || rest.includes(item)).map(item => item.clip);
  }
  return picked;
}
