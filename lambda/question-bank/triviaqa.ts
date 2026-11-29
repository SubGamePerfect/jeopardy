import { createQuestionRecord, QuestionRecord, SourceRecordError } from './records';

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SourceRecordError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SourceRecordError(`${field} must be a non-empty string`);
  }
  return value;
}

export function parseTriviaQaRecord(input: unknown, datasetVersion: string): QuestionRecord {
  const record = object(input, 'record');
  const answer = object(record.Answer, 'Answer');
  let aliases: string[] = [];
  if (answer.Aliases !== undefined) {
    if (!Array.isArray(answer.Aliases)) throw new SourceRecordError('Answer.Aliases must be an array');
    aliases = answer.Aliases.map((alias, index) => string(alias, `Answer.Aliases[${index}]`));
  }
  return createQuestionRecord({
    source: {
      dataset: 'triviaqa',
      datasetVersion,
      recordId: string(record.QuestionId, 'QuestionId'),
    },
    clue: string(record.Question, 'Question'),
    answer: string(answer.Value, 'Answer.Value'),
    aliases,
  });
}
