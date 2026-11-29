const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

export function machineAnswerAliases(clue: string, answer: string): string[] {
  const normalized = answer.normalize('NFKC').toLocaleLowerCase('en-US').trim();
  const howMany = /^\s*how many\b/iu.test(clue);
  if (/^(?:[a-z]\.){2,}[a-z]?\.?$/u.test(normalized)) return [normalized.replace(/\./gu, '')];
  if (/[\p{L}\p{N}]\.$/u.test(normalized)) return [normalized.slice(0, -1)];
  if (howMany && normalized === 'none') return ['0', 'zero'];
  if (/^(?:[0-9]|10)$/u.test(normalized)) {
    const word = NUMBER_WORDS[Number(normalized)];
    return howMany && normalized === '0' ? [word, 'none'] : [word];
  }
  if (howMany) {
    const number = NUMBER_WORDS.indexOf(normalized);
    if (number >= 0) return number === 0 ? ['0', 'none'] : [String(number)];
  }
  return [];
}
