export function normalizeAnswer(answer: string): string {
  return answer.normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[‘’ʼ]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/[‐‑‒–—]/gu, '-')
    .trim().replace(/\s+/gu, ' ');
}

export function matchesAnswer(submitted: string, answer: string, aliases: readonly string[] = []): boolean {
  const normalized = normalizeAnswer(submitted);
  if (!normalized) return false;
  return [answer, ...aliases].some(candidate => {
    const accepted = normalizeAnswer(candidate);
    return accepted.length > 0 && accepted === normalized;
  });
}
