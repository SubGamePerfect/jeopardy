import { createQuestionRecord, QuestionRecord, SourceRecordError } from './records';

export interface SearchQaResult {
  question: QuestionRecord;
  originalCategory: string;
  originalValue: string;
  originalRound: string;
  airDate: string;
  showNumber: string;
}

export function parseSearchQaRecord(input: unknown, datasetVersion: string, recordId: string): SearchQaResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new SourceRecordError('record must be an object');
  const record = input as Record<string, unknown>;
  function readString(field: string): string {
    const value = record[field];
    if (typeof value !== 'string' || !value.trim()) throw new SourceRecordError(`${field} must be a non-empty string`);
    return value.trim();
  }
  const showNumber = record.show_number;
  if ((typeof showNumber !== 'number' && typeof showNumber !== 'string') || !String(showNumber).trim()) {
    throw new SourceRecordError('show_number must be a non-empty string or number');
  }
  const originalCategory = readString('category');
  const originalValue = readString('value');
  const originalRound = readString('round');
  const airDate = readString('air_date');
  const originalShowNumber = String(showNumber);
  return {
    question: createQuestionRecord({
      source: { dataset: 'searchqa', datasetVersion, recordId, original: {
        category: originalCategory, value: originalValue, round: originalRound, airDate, showNumber: originalShowNumber,
      } },
      clue: readString('question'), answer: readString('answer').replace(/\\'/g, "'"),
    }),
    originalCategory, originalValue, originalRound, airDate, showNumber: originalShowNumber,
  };
}
