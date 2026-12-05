const PHRASE_START = /^(someone|somebody|something|anyone|everyone|when|to|by|because|if|that|being|having|it|they|he|she|you|we|i)\b/i;
const VERB = /\b(is|are|was|were|be|been|kills?|killed|has|have|had|does|did|makes?|made|goes|went|gets?|got|becomes?|became|takes?|took|gives?|gave)\b/i;
const MULTI_ANSWER_CLUE = new RegExp([
  String.raw`\bname (?:any )?(?:one|two|three|four|five|both|either)\b`,
  String.raw`\bone of (?:the |its |his |her |their )?(?:two|three|four|five|six|seven|eight|nine|ten|several|many|\d+)\b`,
  String.raw`\b(?:which|what|name the) (?:two|three|four|five) \w+`,
  String.raw`\bboth of\b`,
  String.raw`\bany of (?:the|its|his|her|their)\b`,
].join('|'), 'i');
const SUBJECTIVE_CLUE = /\b(?:do you associate|(?:is|are|most) (?:commonly |often |usually )?associated with|you might think of)\b/i;
// "John Quincy ______" is a fill-in, and "Was it 1868, 1889 or 1901?" hands players the options.
const FORMAT_CLUE = /_{2,}|\b(?:was it|is it|were they|are they)\b[^?]*\bor\b[^?]*\?\s*$/i;

export type ScreenReason = 'phrase-answer' | 'multi-part-answer' | 'multi-answer-clue' | 'subjective-clue' | 'format-clue';

/**
 * Cheap checks for questions players cannot answer fairly: answers that are descriptions rather than
 * names ("someone kills their mother"), answers with two parts, and clues accepting several answers.
 */
export function screenQuestion(item: { clue: string; answer: string }): ScreenReason | undefined {
  const answer = item.answer.replace(/\s+/g, ' ').trim();
  const words = answer.split(' ');
  if (PHRASE_START.test(answer) || (words.length > 5 && VERB.test(answer))) return 'phrase-answer';
  if (/^\d{3,4}s?\s*(?:and|&|,|or)\s*\d{3,4}s?$/i.test(answer) || (answer.match(/,/g) ?? []).length >= 2 ||
      /^both\b/i.test(answer) || /\s(?:and|&)\s.*\s(?:and|&)\s/i.test(answer)) return 'multi-part-answer';
  if (MULTI_ANSWER_CLUE.test(item.clue)) return 'multi-answer-clue';
  if (SUBJECTIVE_CLUE.test(item.clue)) return 'subjective-clue';
  if (FORMAT_CLUE.test(item.clue)) return 'format-clue';
  return undefined;
}
