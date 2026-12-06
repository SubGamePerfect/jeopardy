import { createHash } from 'crypto';
import { createQuestionRecord, QuestionRecord, SourceRecordError } from './records';

/**
 * Open Trivia DB (https://opentdb.com, CC BY-SA 4.0) serves multiple-choice and true/false items.
 * Only items that still make sense without their answer options become clues.
 */

// Stems that point at the answer options, which players never see.
const OPTION_DEPENDENT = [
  /\b(?:which|what|who|where|how many) of (?:these|the following|those|them|the choices|the options)\b/i,
  /\bthe following\b/i,
  /\ball (?:but|except)\b/i,
  /\b(?:NOT|EXCEPT|LEAST|FALSE)\b/,
  /\b(?:which|who|what|where)\b[^?]*\b(?:isn't|is not|wasn't|was not|aren't|are not|weren't|were not|doesn't|does not|didn't|did not|never)\b/i,
  /\b(?:listed|below|above|true or false|correct answer|these (?:answers|options|choices))\b/i,
];
const OPTION_ANSWER = /^(?:all|none|both|neither)(?: of (?:the )?(?:above|these|them))?$/i;

function decode(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new SourceRecordError(`${field} must be a non-empty string`);
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {
    throw new SourceRecordError(`${field} is not valid URL encoding`);
  }
  return text
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&rsquo;|&lsquo;/g, "'").replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&eacute;/g, 'é').replace(/&shy;/g, '').replace(/&hellip;/g, '…')
    .trim();
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SourceRecordError('record must be an object');
  return value as Record<string, unknown>;
}

/** Why an Open Trivia DB item cannot be asked without its options, or undefined when it can. */
export function openTdbRejection(input: unknown): string | undefined {
  const record = object(input);
  if (record.type !== 'multiple') return 'true-false';
  const question = decode(record.question, 'question');
  const answer = decode(record.correct_answer, 'correct_answer');
  if (OPTION_DEPENDENT.some(pattern => pattern.test(question)) || OPTION_ANSWER.test(answer)) return 'option-dependent';
  return undefined;
}

export function parseOpenTdbRecord(input: unknown, datasetVersion: string): QuestionRecord {
  const record = object(input);
  const clue = decode(record.question, 'question');
  return createQuestionRecord({
    // The API has no stable ids, so the question text identifies the item.
    source: { dataset: 'opentdb', datasetVersion, recordId: createHash('sha256').update(clue).digest('hex').slice(0, 16) },
    clue,
    answer: decode(record.correct_answer, 'correct_answer'),
  });
}
