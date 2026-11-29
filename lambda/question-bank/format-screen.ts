export type FormatFlag =
  | 'external-media'
  | 'category-context'
  | 'answer-format'
  | 'incomplete-clue'
  | 'multi-part'
  | 'time-sensitive';

export function formatFlags(clue: string, answer: string): FormatFlag[] {
  const flags: FormatFlag[] = [];
  if (/\b(?:seen here|shown here|pictured|as shown|listen to|hear (?:this|the following)|audio clue|video clue)\b/iu.test(clue) ||
      /^\s*\([^)]*\bclue crew\b[^)]*\)/iu.test(clue) ||
      /\bname of this (?:[\p{L}\p{N}'-]+\s+){0,4}character\b/iu.test(clue) ||
      /<(?:img|audio|video)\b/iu.test(clue)) {
    flags.push('external-media');
  }
  if (/\b(?:this category|the category|each response|each answer|each of your responses)\b/iu.test(clue) ||
      /^\s*\d{4}\s*:\s*[\p{L}\p{N}][^?]*$/u.test(clue) ||
      /^\s*\p{Lu}[\p{L}\s.'-]*(?:\s*,\s*\p{Lu}[\p{L}\s.'-]*){2,}\s*$/u.test(clue)) {
    flags.push('category-context');
  }
  if (/\b(?:in|of|for|with|on|at|from|the|a|an)\s*$/iu.test(clue) || /-(?:LRB|RRB|LSB|RSB)-/u.test(clue) ||
      /-{4,}/u.test(clue) ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(clue)) {
    flags.push('incomplete-clue');
  }
  if (/\b(?:bonus point|for (?:a|one) point each|name (?:a year|two|three|four)|which (?:two|three|four)|and (?:in )?what year)\b/iu.test(clue)) {
    flags.push('multi-part');
  }
  if (/\b(?:current|currently|at present|as of today|next due|most occasions|now runs|number 1 with|plays for)\b/iu.test(clue) ||
      /\bholds?\b.{0,80}\brecord\b/iu.test(clue)) {
    flags.push('time-sensitive');
  }
  const words = answer.trim().match(/[\p{L}]+/gu) ?? [];
  const initials = words.slice(0, -1).map(word => [...word][0]).join('').toLocaleLowerCase('en-US');
  const attachedAcronym = words.length >= 3 && initials.length >= 2 &&
    words[words.length - 1].toLocaleLowerCase('en-US') === initials;
  const acronymExpansion = /\b(?:what|which)\s+does\s+(?:the\s+)?acronym\b.*\b(?:mean|stand for)\b/iu.test(clue) &&
    words.length >= 4;
  if (/^(?:a|an|the)\s/iu.test(answer.trim()) ||
      /^(?:he|she|it|they)\s+(?:is|was|were|has|had|founded|created|invented)\b/iu.test(answer.trim()) ||
      /[()[\]{}]|[&/]|^["“‘']|["”’']$/u.test(answer.trim()) ||
      /\s[–—]\s/u.test(answer) || answer.trim().length > 80 ||
      /\b\d{3,4}\s*[-–—]\s*\d{3,4}\b/u.test(answer) ||
      /\s+or\s+/iu.test(answer) || attachedAcronym || acronymExpansion || words.length > 8) {
    flags.push('answer-format');
  }
  return flags;
}
