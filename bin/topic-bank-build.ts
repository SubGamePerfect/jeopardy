#!/usr/bin/env node
/**
 * Builds, stages and activates a topic-index question bank (format topic-index-v1).
 *
 *   build    --prepared p.jsonl --labels l.jsonl --embeddings e.jsonl --version v --out dir
 *            [--curation c.jsonl] [--eras eras.jsonl] [--board-fit fit.jsonl] [--sources triviaqa,quasar-t,opentdb]
 *   stage    --dir dir --bucket b               upload dir to s3://b/topic-index/<version>/
 *   activate --version v --bucket b --table t   verify the staged index, then point BANK/ACTIVE at it
 *   deactivate --table t                        mark the active bank unavailable
 *   rollback --table t                          restore the previously active pointer
 */
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createInterface } from 'readline';
import { gunzipSync, gzipSync } from 'zlib';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { questionFingerprint, SourceReference } from '../lambda/question-bank/records';
import { ANSWER_TYPES, TOPIC_IDS, TOPICS } from '../lambda/question-bank/taxonomy';
import { ACTIVE_BANK_KEY } from '../lambda/question-bank/topic-bank';
import { AUDIENCES, Audience, EMBEDDING_DIMENSIONS, encodeSource, IndexMeta, IndexRow, INDEX_FORMAT, quantize, TopicIndex } from '../lambda/question-bank/topic-index';

const PREVIOUS_BANK_KEY = { PK: 'BANK', SK: 'PREVIOUS' } as const;
const BOARD_TOPIC_RANK = 3;
const CLEARED_SOURCES = ['triviaqa', 'quasar-t'];

interface Prepared { id: string; clue: string; answer: string; aliases: string[]; sources: SourceReference[] }
interface Label { id: string; topics: string[]; answerType: string; percentCorrect: number; displayAnswer: string; flags: string[] }
interface EraLabel { id: string; era: number | null; audience: Audience }

async function* jsonl<T>(path: string): AsyncGenerator<T> {
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) if (line.trim()) yield JSON.parse(line) as T;
}

function args(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error(`Bad argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

function required(options: Record<string, string>, ...names: string[]): void {
  for (const name of names) if (!options[name]) throw new Error(`--${name} is required`);
}

const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('en-US')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Repairs source casing ("SALVADOR DALI", "roy lichtenstein") using an alias that differs only in
 * case or diacritics; all-caps answers without one are title-cased.
 */
export function casedAnswer(answer: string, aliases: readonly string[]): string {
  const letters = answer.replace(/[^\p{L}]/gu, '');
  const allCaps = letters.length >= 4 && letters === letters.toLocaleUpperCase('en-US');
  const allLower = letters.length > 0 && letters === letters.toLocaleLowerCase('en-US');
  if (!allCaps && !allLower) return answer;
  const mixed = aliases.find(alias => fold(alias) === fold(answer) && /\p{Lu}/u.test(alias) && /\p{Ll}/u.test(alias));
  if (mixed) return mixed;
  if (allCaps && /\s/.test(answer.trim())) {
    return answer.toLocaleLowerCase('en-US').replace(/(^|[\s\-'(])(\p{L})/gu, (_, lead: string, letter: string) => lead + letter.toLocaleUpperCase('en-US'));
  }
  return answer;
}

/** Source answers still all-lowercase phrases or long all-caps words are usually unedited (and often misspelled). */
export function unrepairedCasing(answer: string): boolean {
  const letters = answer.replace(/[^\p{L}]/gu, '');
  if (!letters) return false;
  if (letters === letters.toLocaleLowerCase('en-US')) return /\s/.test(answer.trim()) && !/^[\p{N}\p{Sc}-]/u.test(answer.trim());
  return letters === letters.toLocaleUpperCase('en-US') && letters.length > 5;
}

/**
 * Maps the model's percent-correct estimates to five bands by cumulative share, keeping tied
 * estimates in the same band (the model snaps to a few anchor values). Higher percent = lower value.
 */
export function percentBands(percents: readonly number[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const percent of percents) counts.set(percent, (counts.get(percent) ?? 0) + 1);
  const distinct = [...counts.keys()].sort((a, b) => b - a);
  const bands = new Map<number, number>();
  let seen = 0;
  for (const percent of distinct) {
    const count = counts.get(percent)!;
    const midpoint = (seen + count / 2) / percents.length;
    bands.set(percent, Math.min(5, Math.floor(midpoint * 5) + 1));
    seen += count;
  }
  return bands;
}

const folded = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();

/**
 * Returns the copy-edited clue when it is a safe substitute for the source clue: similar length
 * and not newly revealing the answer. Otherwise returns the source clue.
 */
export function polishedClue(source: string, polished: string | undefined, answer: string): string {
  const candidate = polished?.trim();
  if (!candidate || candidate === source) return source;
  const ratio = candidate.length / Math.max(1, source.length);
  if (ratio < 0.6 || ratio > 1.6) return source;
  const target = folded(answer);
  if (target.length >= 3 && folded(candidate).includes(target) && !folded(source).includes(target)) return source;
  return candidate;
}

/** Picks the tagged topic whose centroid agrees with the question embedding, or -1. */
export function boardTopicFor(topicIdxs: readonly number[], similarities: Float32Array, rank = BOARD_TOPIC_RANK): number {
  const top = [...similarities.keys()].sort((a, b) => similarities[b] - similarities[a]).slice(0, rank);
  return topicIdxs.find(index => top.includes(index)) ?? -1;
}

async function build(options: Record<string, string>): Promise<void> {
  required(options, 'prepared', 'labels', 'embeddings', 'version', 'out');
  if (options.version.includes('#') || options.version.includes('/')) throw new Error('Invalid version');
  const sources = options.sources ? options.sources.split(',').map(source => source.trim()).filter(Boolean) : CLEARED_SOURCES;
  const curation = new Map<string, { clue: string; verdict: string; topic?: string | null }>();
  if (options.curation) {
    for await (const row of jsonl<{ id: string; clue?: string; verdict?: string; topic?: string | null; error?: string }>(options.curation)) {
      if (!row.error && row.clue && row.verdict) curation.set(row.id, { clue: row.clue, verdict: row.verdict, topic: row.topic });
    }
  }
  const labels = new Map<string, Label>();
  for await (const row of jsonl<Label & { error?: string }>(options.labels)) if (!('error' in row)) labels.set(row.id, row);
  const eras = new Map<string, EraLabel>();
  if (options.eras) {
    for await (const row of jsonl<EraLabel & { error?: string }>(options.eras)) if (!('error' in row)) eras.set(row.id, row);
  }
  // Board-pool questions a player would not expect under the category label stay searchable but leave the pool.
  const misfits = new Set<string>();
  if (options['board-fit']) {
    for await (const row of jsonl<{ id: string; topic: string; fit?: boolean }>(options['board-fit'])) {
      if (row.fit === false) misfits.add(`${row.id}\u0000${row.topic}`);
    }
  }
  const vectors = new Map<string, Float32Array>();
  for await (const row of jsonl<{ id: string; v: number[] }>(options.embeddings)) {
    if (row.v.length === EMBEDDING_DIMENSIONS) vectors.set(row.id, Float32Array.from(row.v));
  }
  const topics = TOPICS.map(topic => topic.id);
  const topicIndex = new Map(topics.map((id, index) => [id, index]));
  const answerTypes: string[] = [...ANSWER_TYPES];
  const answerTypeIndex = new Map<string, number>(answerTypes.map((id, index) => [id, index]));
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const kept: { prepared: Prepared; label: Label; topicIdxs: number[]; vector: Float32Array; id: string; clue: string; answer: string }[] = [];
  const ids = new Set<string>();
  for await (const prepared of jsonl<Prepared>(options.prepared)) {
    const label = labels.get(prepared.id);
    const vector = vectors.get(prepared.id);
    if (!label) { skip('unlabeled'); continue; }
    if (label.flags.length) { skip('flagged'); continue; }
    if (!vector) { skip('no-embedding'); continue; }
    const edit = curation.get(prepared.id);
    if (options.curation && !edit) { skip('uncurated'); continue; }
    if (edit && edit.verdict !== 'ok') { skip(`curation-${edit.verdict}`); continue; }
    const tagged = edit?.topic && TOPIC_IDS.has(edit.topic) ? [edit.topic, ...label.topics] : label.topics;
    const topicIdxs = [...new Set(tagged.filter(topic => TOPIC_IDS.has(topic)))].map(topic => topicIndex.get(topic)!);
    if (!topicIdxs.length || !answerTypeIndex.has(label.answerType)) { skip('invalid-label'); continue; }
    if (questionFingerprint(prepared.clue, prepared.answer) !== prepared.id) { skip('id-mismatch'); continue; }
    if (!prepared.sources.some(source => sources.includes(source.dataset))) { skip('source-excluded'); continue; }
    const display = label.displayAnswer?.trim();
    const answer = casedAnswer(
      display && display !== prepared.answer && fold(display) === fold(prepared.answer) ? display : prepared.answer,
      prepared.aliases,
    );
    if (unrepairedCasing(answer)) { skip('answer-casing'); continue; }
    const clue = polishedClue(prepared.clue, edit?.clue, answer);
    // Ids fingerprint the text players see, so a copy-edited clue gets a new id.
    const id = questionFingerprint(clue, answer);
    if (ids.has(id)) { skip('duplicate'); continue; }
    ids.add(id);
    kept.push({ prepared, label, topicIdxs, vector, id, clue, answer });
  }

  const centroids = topics.map(() => new Float32Array(EMBEDDING_DIMENSIONS));
  for (const item of kept) {
    const centroid = centroids[item.topicIdxs[0]];
    for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) centroid[d] += item.vector[d];
  }
  for (const centroid of centroids) {
    const norm = Math.hypot(...centroid) || 1;
    for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) centroid[d] /= norm;
  }
  const bands = percentBands(kept.map(item => item.label.percentCorrect));
  const similarities = new Float32Array(topics.length);
  const bandCounts = [0, 0, 0, 0, 0];
  let displayChanged = 0;
  let cluesPolished = 0;
  let boardTagged = 0;
  let boardMisfits = 0;
  let eraLabeled = 0;
  const questions: IndexRow[] = kept.map(({ prepared, label, topicIdxs, vector, id, clue, answer }) => {
    for (let t = 0; t < topics.length; t++) {
      const centroid = centroids[t];
      let dot = 0;
      for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) dot += centroid[d] * vector[d];
      similarities[t] = dot;
    }
    const matched = boardTopicFor(topicIdxs, similarities);
    const board = matched >= 0 && misfits.has(`${id}\u0000${topics[matched]}`) ? -1 : matched;
    if (board >= 0) boardTagged++;
    else if (matched >= 0) boardMisfits++;
    const band = bands.get(label.percentCorrect)!;
    bandCounts[band - 1]++;
    if (answer !== prepared.answer) displayChanged++;
    if (clue !== prepared.clue) cluesPolished++;
    // Players may type the source spelling, so it stays an accepted alias.
    const aliases = answer === prepared.answer ? prepared.aliases : [...new Set([prepared.answer, ...prepared.aliases])].filter(alias => alias !== answer);
    const row: IndexRow = [id, clue, answer, aliases, prepared.sources.map(encodeSource), topicIdxs,
      answerTypeIndex.get(label.answerType)!, band, label.percentCorrect, board];
    if (options.eras) {
      const era = eras.get(prepared.id);
      if (era) eraLabeled++;
      const decade = Number.isInteger(era?.era) && era!.era! >= 1000 && era!.era! <= 2100 ? Math.floor(era!.era! / 10) * 10 : 0;
      row.push(decade, era ? AUDIENCES.indexOf(era.audience) : -1);
    }
    return row;
  });
  const meta: IndexMeta = { format: INDEX_FORMAT, version: options.version, dimensions: EMBEDDING_DIMENSIONS, topics, answerTypes, questions };
  const vectorBytes = new Uint8Array(kept.length * EMBEDDING_DIMENSIONS);
  kept.forEach((item, index) => vectorBytes.set(new Uint8Array(quantize([...item.vector]).buffer), index * EMBEDDING_DIMENSIONS));
  const index = TopicIndex.decode(meta, vectorBytes);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, 'meta.json.gz'), gzipSync(JSON.stringify(meta), { level: 9 }));
  writeFileSync(join(options.out, 'vectors.i8'), vectorBytes);
  const pools = topics.map(topic => ({ topic, pool: index.boardPool(topic).length }));
  const report = {
    version: options.version, sources, questions: questions.length, skipped, displayChanged, cluesPolished, boardTagged, boardMisfits, eraLabeled,
    bandCounts, bandByPercent: Object.fromEntries(bands),
    boardPools: pools.sort((a, b) => b.pool - a.pool),
  };
  writeFileSync(join(options.out, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, boardPools: undefined }, null, 2));
}

async function stage(options: Record<string, string>): Promise<void> {
  required(options, 'dir', 'bucket');
  const meta = JSON.parse(gunzipSync(readFileSync(join(options.dir, 'meta.json.gz'))).toString('utf8')) as IndexMeta;
  const s3 = new S3Client({});
  const prefix = `topic-index/${meta.version}/`;
  for (const [name, type] of [['meta.json.gz', 'application/gzip'], ['vectors.i8', 'application/octet-stream'], ['report.json', 'application/json']]) {
    await s3.send(new PutObjectCommand({
      Bucket: options.bucket, Key: `${prefix}${name}`, Body: readFileSync(join(options.dir, name)), ContentType: type,
    }));
    console.log(`uploaded s3://${options.bucket}/${prefix}${name}`);
  }
}

async function activate(options: Record<string, string>): Promise<void> {
  required(options, 'version', 'bucket', 'table');
  const s3 = new S3Client({});
  const prefix = `topic-index/${options.version}/`;
  const read = async (name: string) => {
    const object = await s3.send(new GetObjectCommand({ Bucket: options.bucket, Key: `${prefix}${name}` }));
    return object.Body!.transformToByteArray();
  };
  const index = TopicIndex.decode(JSON.parse(gunzipSync(await read('meta.json.gz')).toString('utf8')), await read('vectors.i8'));
  if (index.version !== options.version) throw new Error('Staged index version does not match');
  const report = JSON.parse(Buffer.from(await read('report.json')).toString('utf8')) as { sources?: string[] };
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const current = (await db.send(new GetCommand({ TableName: options.table, Key: ACTIVE_BANK_KEY, ConsistentRead: true }))).Item;
  const pointer = {
    ...ACTIVE_BANK_KEY, status: 'ready', version: options.version, format: INDEX_FORMAT, indexPrefix: prefix,
    clearedSources: report.sources ?? CLEARED_SOURCES, questionCount: index.questions.length, activatedAt: new Date().toISOString(),
  };
  await db.send(new TransactWriteCommand({ TransactItems: [
    ...(current ? [{ Put: { TableName: options.table, Item: { ...current, ...PREVIOUS_BANK_KEY } } }] : []),
    { Put: { TableName: options.table, Item: pointer } },
  ] }));
  console.log(`activated ${options.version} (${index.questions.length} questions)`);
}

async function deactivate(options: Record<string, string>): Promise<void> {
  required(options, 'table');
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const current = (await db.send(new GetCommand({ TableName: options.table, Key: ACTIVE_BANK_KEY, ConsistentRead: true }))).Item;
  if (!current) throw new Error('No active bank pointer');
  await db.send(new PutCommand({ TableName: options.table, Item: { ...current, status: 'disabled', disabledAt: new Date().toISOString() } }));
  console.log(`deactivated ${current.version}`);
}

async function rollback(options: Record<string, string>): Promise<void> {
  required(options, 'table');
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const previous = (await db.send(new GetCommand({ TableName: options.table, Key: PREVIOUS_BANK_KEY, ConsistentRead: true }))).Item;
  if (!previous) throw new Error('No previous bank pointer');
  await db.send(new PutCommand({ TableName: options.table, Item: { ...previous, ...ACTIVE_BANK_KEY } }));
  console.log(`restored ${previous.version} (status ${previous.status})`);
}

/** Writes the taxonomy JSON consumed by `enrich-questions-bedrock.py label --taxonomy`. */
async function taxonomy(options: Record<string, string>): Promise<void> {
  if (!options.out) throw new Error('--out is required');
  writeFileSync(options.out, JSON.stringify({ topics: TOPICS, answerTypes: ANSWER_TYPES }));
  console.log(`wrote ${TOPICS.length} topics and ${ANSWER_TYPES.length} answer types to ${options.out}`);
}

const commands: Record<string, (options: Record<string, string>) => Promise<void>> = {
  taxonomy, build, stage, activate, deactivate, rollback,
};

if (require.main === module) {
  const [command, ...rest] = process.argv.slice(2);
  const run = commands[command];
  if (!run) {
    console.error(`Usage: topic-bank-build <${Object.keys(commands).join('|')}> [--option value ...]`);
    process.exit(2);
  }
  run(args(rest)).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
