export function normalizeAnswer(answer: string): string {
  return answer.normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[‘’ʼ]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/[‐‑‒–—]/gu, '-')
    .trim().replace(/\s+/gu, ' ');
}

const QUESTION_PREFIX = /^(?:(?:who|what|where|when|which)(?: (?:is|are|was|were))?|(?:who|what|where)'s)\s+/u;
const ARTICLE = /^(?:the|a|an)\s+/u;
const SUFFIX = /\s+(?:jr|sr|ii|iii)$/u;

/** Spoken-equivalent comparison key: drops accents, punctuation, spacing, articles and Jeopardy phrasing. */
export function answerKey(answer: string): string {
  let text = normalizeAnswer(answer).normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/\+/gu, ' plus ').replace(/#/gu, ' sharp ').replace(/&/gu, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/gu, ' ').trim()
    .replace(/\?$/u, '');
  text = text.replace(QUESTION_PREFIX, '').replace(ARTICLE, '').replace(SUFFIX, '');
  return text.replace(/\s+/gu, '');
}

function editDistanceWithin(a: string, b: string, limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit) return false;
  let previous2: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        current[j] = Math.min(current[j], previous2[j - 2] + 1);
      }
    }
    if (Math.min(...current) > limit) return false;
    previous2 = previous;
    previous = current;
  }
  return previous[b.length] <= limit;
}

function candidates(answer: string): string[] {
  const withoutParenthetical = answer.replace(/\s*\([^)]*\)\s*/gu, ' ').trim();
  return withoutParenthetical && withoutParenthetical !== answer ? [answer, withoutParenthetical] : [answer];
}

export function matchesAnswer(submitted: string, answer: string, aliases: readonly string[] = []): boolean {
  const key = answerKey(submitted);
  if (!key) return false;
  return [answer, ...aliases].flatMap(candidates).some(candidate => {
    const accepted = answerKey(candidate);
    if (!accepted) return false;
    if (accepted === key) return true;
    if (/\p{N}/u.test(accepted) || /\p{N}/u.test(key)) return false;
    const allowed = accepted.length >= 10 ? 2 : accepted.length >= 5 ? 1 : 0;
    return allowed > 0 && editDistanceWithin(key, accepted, allowed);
  });
}
