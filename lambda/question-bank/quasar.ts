import { createQuestionRecord, QuestionRecord, SourceRecordError } from './records';

function decodeUnicodeEscapes(value: string): string {
  return value.replace(/(\\+)(u[0-9a-f]{4})/giu, (match, slashes: string, escape: string) => {
    if (slashes.length % 2 === 0) return match;
    const code = Number.parseInt(escape.slice(1), 16);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0xd800 && code <= 0xdfff)) return match;
    return slashes.slice(0, -1) + String.fromCharCode(code);
  });
}

export function parseQuasarTRecord(input: unknown, datasetVersion: string): QuestionRecord {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new SourceRecordError('record must be an object');
  const record = input as Record<string, unknown>;
  function readString(field: string): string {
    const value = record[field];
    if (typeof value !== 'string' || !value.trim()) throw new SourceRecordError(`${field} must be a non-empty string`);
    return value;
  }
  return createQuestionRecord({
    source: { dataset: 'quasar-t', datasetVersion, recordId: readString('uid') },
    clue: decodeUnicodeEscapes(readString('question')), answer: decodeUnicodeEscapes(readString('answer')),
  });
}
