import { createHash } from 'crypto';

export class SourceRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceRecordError';
  }
}

export type Dataset = 'triviaqa' | 'searchqa' | 'quasar-t' | 'opentdb';
export const DATASETS: readonly Dataset[] = ['triviaqa', 'searchqa', 'quasar-t', 'opentdb'];

export interface SourceReference {
  dataset: Dataset;
  datasetVersion: string;
  recordId: string;
  original?: {
    category: string;
    value: string;
    round: string;
    airDate: string;
    showNumber: string;
  };
}

export interface SourceQuestion {
  source: SourceReference;
  clue: string;
  answer: string;
  aliases?: string[];
}

export interface QuestionRecord {
  id: string;
  revision: string;
  clue: string;
  answer: string;
  aliases: string[];
  sources: SourceReference[];
}

export interface CommentaryContext {
  questionId: string;
  questionRevision: string;
  language?: string;
  spokenClue?: string;
  spokenAnswer?: string;
  pronunciationHints?: string[];
  facts?: {
    text: string;
    sourceReference: string;
    rightsStatus: 'cleared' | 'unverified';
    verificationStatus: 'verified' | 'unverified';
    confidence?: number;
    checkedAt?: string;
  }[];
  enrichmentVersion: string;
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function text(value: string, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SourceRecordError(`${field} must be a non-empty string`);
  }
  return value.trim().replace(/\s+/gu, ' ');
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/gu, ' ').trim();
}

export function questionFingerprint(clue: string, answer: string): string {
  return hash(JSON.stringify([normalize(text(clue, 'clue')), normalize(text(answer, 'answer'))]));
}

export function questionRevision(clue: string, answer: string, aliases: readonly string[]): string {
  return hash(JSON.stringify([clue, answer, aliases]));
}

export function createQuestionRecord(input: SourceQuestion): QuestionRecord {
  const { dataset } = input.source;
  if (!DATASETS.includes(dataset)) {
    throw new SourceRecordError('Unsupported dataset');
  }
  const source: SourceReference = {
    dataset,
    datasetVersion: text(input.source.datasetVersion, 'datasetVersion'),
    recordId: text(input.source.recordId, 'recordId'),
    ...(input.source.original ? { original: {
      category: text(input.source.original.category, 'original category'),
      value: text(input.source.original.value, 'original value'),
      round: text(input.source.original.round, 'original round'),
      airDate: text(input.source.original.airDate, 'original air date'),
      showNumber: text(input.source.original.showNumber, 'original show number'),
    } } : {}),
  };
  const clue = text(input.clue, 'clue');
  const answer = text(input.answer, 'answer');
  const aliases = [...new Set((input.aliases ?? []).map(alias => text(alias, 'alias')))];
  const id = questionFingerprint(clue, answer);
  const revision = questionRevision(clue, answer, aliases);
  return { id, revision, clue, answer, aliases, sources: [source] };
}

export function mergeQuestionRecords(records: readonly QuestionRecord[]): QuestionRecord {
  if (records.length === 0) throw new Error('At least one question is required');
  const [first, ...others] = records;
  if (others.some(record => record.id !== first.id)) {
    throw new Error('Cannot merge different questions');
  }
  const sources = new Map<string, SourceReference>();
  const aliases = new Set<string>();
  for (const record of records) {
    for (const source of record.sources) {
      sources.set(JSON.stringify([source.dataset, source.datasetVersion, source.recordId]), source);
    }
    for (const alias of record.aliases) aliases.add(alias);
  }
  const mergedAliases = [...aliases].sort();
  return {
    ...first,
    aliases: mergedAliases,
    revision: questionRevision(first.clue, first.answer, mergedAliases),
    sources: [...sources.values()].sort((a, b) =>
      JSON.stringify([a.dataset, a.datasetVersion, a.recordId])
        .localeCompare(JSON.stringify([b.dataset, b.datasetVersion, b.recordId])),
    ),
  };
}
