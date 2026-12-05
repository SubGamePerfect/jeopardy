import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { relative, resolve, sep } from 'path';
import { createInterface } from 'readline';
import { createGunzip } from 'zlib';
import { DatasetClearance, validateClearances } from './publication';
import { Dataset, QuestionRecord, SourceRecordError } from './records';
import { parseTriviaQaRecord } from './triviaqa';
import { parseSearchQaRecord } from './searchqa';
import { parseQuasarTRecord } from './quasar';
import { QUESTION_VALUES } from './selection';
import { parseReviewedAliases } from './reviewed-aliases';
import { parseReviewedCorrection } from './reviewed-correction';

export type SourceFormat = 'triviaqa-json' | 'searchqa-json' | 'quasar-t-jsonl-gz';

export interface SourceFile {
  dataset: Dataset;
  version: string;
  name: string;
  path: string;
  sha256: string;
  format: SourceFormat;
}

export interface IngestedRecord {
  dataset: Dataset;
  version: string;
  recordId: string;
  fingerprint: string;
  recordDigest: string;
  record: unknown;
}

export interface IngestionRejection {
  dataset: Dataset;
  version: string;
  file: string;
  index: number;
  reason: string;
}

export interface IngestionManifest {
  version: string;
  clearances: DatasetClearance[];
  files: SourceFile[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function sourceManifestDigest(manifest: IngestionManifest): string {
  const files = manifest.files.map(({ dataset, version, name, sha256, format }) =>
    ({ dataset, version, name, sha256, format }))
    .sort((a, b) => JSON.stringify([a.dataset, a.version, a.name]).localeCompare(JSON.stringify([b.dataset, b.version, b.name])));
  return digest({ version: manifest.version, files });
}

export function parseIngestionManifest(value: unknown): IngestionManifest {
  if (!isObject(value) || typeof value.version !== 'string' || !value.version.trim() ||
      value.version.includes('#') || !Array.isArray(value.clearances) || !Array.isArray(value.files)) {
    throw new Error('Invalid ingestion manifest');
  }
  for (const clearance of value.clearances) {
    if (!isObject(clearance) || !['triviaqa', 'searchqa', 'quasar-t'].includes(String(clearance.dataset)) ||
        typeof clearance.version !== 'string' || typeof clearance.rightsEvidence !== 'string' ||
        typeof clearance.approvedBy !== 'string') throw new Error('Invalid source clearance');
  }
  const clearances = value.clearances as DatasetClearance[];
  const files = value.files as SourceFile[];
  validateSourceFiles(files, clearances);
  return { version: value.version, clearances, files };
}

export function validateSourceFiles(files: readonly SourceFile[], clearances: readonly DatasetClearance[]): void {
  validateClearances(clearances);
  if (!Array.isArray(files) || files.length === 0) throw new Error('At least one source file is required');
  const names = new Set<string>();
  const expectedFormats: Partial<Record<Dataset, SourceFormat>> = {
    triviaqa: 'triviaqa-json', searchqa: 'searchqa-json', 'quasar-t': 'quasar-t-jsonl-gz',
  };
  for (const file of files) {
    if (!isObject(file) ||
        (file.dataset !== 'triviaqa' && file.dataset !== 'searchqa' && file.dataset !== 'quasar-t') ||
        expectedFormats[file.dataset] !== file.format ||
        typeof file.version !== 'string' || !file.version.trim() ||
        !clearances.some(item => item.dataset === file.dataset && item.version === file.version) ||
        typeof file.name !== 'string' || !file.name.trim() ||
        typeof file.path !== 'string' || !file.path.trim() ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error('Invalid source file, checksum, format, or clearance');
    }
    const key = JSON.stringify([file.dataset, file.version, file.name]);
    if (names.has(key)) throw new Error('Source file names must be unique within a dataset version');
    names.add(key);
  }
}

async function checksum(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function scanSearchQaDirectory(root: string, version: string, outputDirectory: string): Promise<SourceFile[]> {
  if (!root.trim() || !version.trim() || !outputDirectory.trim()) throw new Error('Invalid SearchQA scan arguments');
  const absoluteRoot = resolve(root);
  const files: SourceFile[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('SearchQA scan does not follow symbolic links');
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        files.push({
          dataset: 'searchqa', version, name: relative(absoluteRoot, path).split(sep).join('/'),
          path: relative(resolve(outputDirectory), path), sha256: await checksum(path), format: 'searchqa-json',
        });
      }
    }
  }
  await visit(absoluteRoot);
  if (!files.length) throw new Error('SearchQA directory contains no JSON files');
  return files;
}

function selectRecord(dataset: Dataset, input: unknown): unknown {
  if (!isObject(input)) return input;
  if (dataset === 'triviaqa') {
    const answer = isObject(input.Answer)
      ? { Value: input.Answer.Value, Aliases: input.Answer.Aliases } : input.Answer;
    return { QuestionId: input.QuestionId, Question: input.Question, Answer: answer };
  }
  if (dataset === 'searchqa') return {
    category: input.category, air_date: input.air_date, question: input.question,
    value: input.value, answer: input.answer, round: input.round, show_number: input.show_number,
  };
  return { uid: input.uid, question: input.question, answer: input.answer };
}

async function* records(file: SourceFile): AsyncGenerator<unknown> {
  if (file.format === 'quasar-t-jsonl-gz') {
    const input = createReadStream(file.path);
    const gunzip = createGunzip();
    input.on('error', error => gunzip.destroy(error));
    const lines = createInterface({ input: input.pipe(gunzip), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) throw new Error('Empty JSONL record');
        try {
          yield JSON.parse(line) as unknown;
        } catch (error) {
          if (error instanceof SyntaxError) throw new Error('Invalid JSONL source file');
          throw error;
        }
      }
    } finally {
      lines.close();
      input.destroy();
      gunzip.destroy();
    }
    return;
  }
  const contents = await readFile(file.path, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid JSON source file');
    throw error;
  }
  if (file.format === 'triviaqa-json') {
    if (!isObject(value) || !Array.isArray(value.Data)) throw new Error('TriviaQA source must contain a Data array');
    yield* value.Data;
  } else {
    yield value;
  }
}

export type IngestionEntry =
  | { kind: 'record'; value: IngestedRecord }
  | { kind: 'rejected'; value: IngestionRejection };

export async function* ingestSourceEntries(
  files: readonly SourceFile[],
  clearances: readonly DatasetClearance[],
): AsyncGenerator<IngestionEntry> {
  validateSourceFiles(files, clearances);
  const identities = new Set<string>();
  for (const file of files) {
    if (await checksum(file.path) !== file.sha256) throw new Error(`Checksum mismatch for source ${file.name}`);
    let index = 0;
    for await (const input of records(file)) {
      index++;
      const record = selectRecord(file.dataset, input);
      let parsed: QuestionRecord;
      try {
        parsed = file.dataset === 'triviaqa' ? parseTriviaQaRecord(record, file.version) :
          file.dataset === 'searchqa' ? parseSearchQaRecord(record, file.version, file.name).question :
            parseQuasarTRecord(record, file.version);
      } catch (error) {
        if (!(error instanceof SourceRecordError)) throw error;
        yield { kind: 'rejected', value: { dataset: file.dataset, version: file.version, file: file.name, index, reason: error.message } };
        continue;
      }
      const recordId = parsed.sources[0].recordId;
      const key = JSON.stringify([file.dataset, file.version, recordId]);
      if (identities.has(key)) throw new Error(`Duplicate source record ID in ${file.dataset}`);
      identities.add(key);
      yield { kind: 'record', value: { dataset: file.dataset, version: file.version, recordId, fingerprint: parsed.id,
        recordDigest: digest(record), record } };
    }
    if (await checksum(file.path) !== file.sha256) throw new Error(`Source changed during ingestion: ${file.name}`);
  }
}

export async function ingestSourceFiles(
  files: readonly SourceFile[],
  clearances: readonly DatasetClearance[],
): Promise<{ records: IngestedRecord[]; rejected: IngestionRejection[] }> {
  const output: IngestedRecord[] = [];
  const rejected: IngestionRejection[] = [];
  for await (const entry of ingestSourceEntries(files, clearances)) {
    if (entry.kind === 'record') output.push(entry.value);
    else rejected.push(entry.value);
  }
  return { records: output, rejected };
}

function assembleInput(
  manifestValue: unknown, ingestionValue: unknown, reviewValue: unknown, mode: 'reviewed' | 'machine',
) {
  const manifest = parseIngestionManifest(manifestValue);
  if (!isObject(ingestionValue) || ingestionValue.version !== manifest.version ||
      ingestionValue.manifestDigest !== sourceManifestDigest(manifest) ||
      !Array.isArray(ingestionValue.records) || !Array.isArray(ingestionValue.rejected) ||
      !isObject(reviewValue) || !Array.isArray(reviewValue.categories) || !Array.isArray(reviewValue.assignments)) {
    throw new Error('Invalid ingestion result or review');
  }
  const records = new Map<string, Record<string, unknown>>();
  for (const record of ingestionValue.records) {
    if (!isObject(record) || typeof record.dataset !== 'string' || typeof record.version !== 'string' ||
        typeof record.recordId !== 'string' || typeof record.fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(record.fingerprint) || typeof record.recordDigest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(record.recordDigest)) throw new Error('Invalid ingested record');
    const key = JSON.stringify([record.dataset, record.version, record.recordId]);
    if (records.has(key)) throw new Error('Duplicate ingested source record');
    records.set(key, record);
  }
  const seen = new Set<string>();
  const assignments = reviewValue.assignments.map((entry: unknown) => {
    if (!isObject(entry) || typeof entry.dataset !== 'string' || typeof entry.version !== 'string' ||
        typeof entry.recordId !== 'string' || typeof entry.fingerprint !== 'string' ||
        typeof entry.recordDigest !== 'string' ||
        typeof entry.categoryId !== 'string' || !entry.categoryId.trim() ||
        (mode === 'reviewed' && (typeof entry.reviewedBy !== 'string' || !entry.reviewedBy.trim())) ||
        (mode === 'machine' && (typeof entry.preparedBy !== 'string' || !entry.preparedBy.trim() ||
          entry.reviewedBy !== undefined || entry.reviewedAliases !== undefined || entry.correction !== undefined ||
          (entry.approvedAliases !== undefined && (!Array.isArray(entry.approvedAliases) || entry.approvedAliases.length !== 0)))) ||
        !QUESTION_VALUES.some(value => value === entry.value)) {
      throw new Error('Invalid reviewed assignment');
    }
    const key = JSON.stringify([entry.dataset, entry.version, entry.recordId]);
    const source = records.get(key);
    if (!source || source.fingerprint !== entry.fingerprint || source.recordDigest !== entry.recordDigest) {
      throw new Error('Review does not match the ingested record');
    }
    if (digest(source.record) !== source.recordDigest) throw new Error('Reviewed source record has changed');
    let parsed: QuestionRecord;
    try {
      parsed = entry.dataset === 'triviaqa' ? parseTriviaQaRecord(source.record, entry.version) :
        entry.dataset === 'searchqa' ? parseSearchQaRecord(source.record, entry.version, entry.recordId).question :
          entry.dataset === 'quasar-t' ? parseQuasarTRecord(source.record, entry.version) :
            (() => { throw new Error('Invalid reviewed dataset'); })();
    } catch (error) {
      if (error instanceof SourceRecordError) throw new Error('Reviewed source record is invalid');
      throw error;
    }
    if (parsed.id !== entry.fingerprint || parsed.sources[0].recordId !== entry.recordId) {
      throw new Error('Reviewed source record has changed');
    }
    if ((entry.clue !== undefined && entry.clue !== parsed.clue) ||
        (entry.answer !== undefined && entry.answer !== parsed.answer)) {
      throw new Error('Reviewed preview does not match the source record');
    }
    if (parsed.aliases.length && entry.approvedAliases === undefined) {
      throw new Error('Answer aliases require explicit review');
    }
    if (entry.approvedAliases !== undefined &&
        (!Array.isArray(entry.approvedAliases) ||
         entry.approvedAliases.some(alias => typeof alias !== 'string' || !parsed.aliases.includes(alias)) ||
         new Set(entry.approvedAliases).size !== entry.approvedAliases.length)) {
      throw new Error('Approved aliases must be distinct source aliases');
    }
    if (seen.has(key)) throw new Error('Duplicate reviewed assignment');
    seen.add(key);
    return {
      dataset: entry.dataset, version: entry.version, recordId: entry.recordId,
      fingerprint: source.fingerprint, recordDigest: source.recordDigest,
      categoryId: entry.categoryId, value: entry.value,
      ...(mode === 'reviewed' ? { reviewedBy: entry.reviewedBy } : { preparedBy: entry.preparedBy }),
      record: source.record,
      ...(entry.approvedAliases === undefined ? {} : { approvedAliases: entry.approvedAliases }),
      ...(entry.reviewedAliases === undefined ? {} : { reviewedAliases: parseReviewedAliases(entry.reviewedAliases) }),
      ...(entry.correction === undefined ? {} : { correction: parseReviewedCorrection(entry.correction) }),
    };
  });
  return {
    version: manifest.version, clearances: manifest.clearances,
    categories: reviewValue.categories, records: assignments,
    ...(mode === 'machine' ? { preparation: 'machine' as const } : {}),
  };
}

export function assembleReviewedInput(manifestValue: unknown, ingestionValue: unknown, reviewValue: unknown) {
  return assembleInput(manifestValue, ingestionValue, reviewValue, 'reviewed');
}

export function assembleMachineInput(manifestValue: unknown, ingestionValue: unknown, assignments: unknown) {
  return assembleInput(manifestValue, ingestionValue, assignments, 'machine');
}
