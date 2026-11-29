#!/usr/bin/env node
/**
 * Builds, stages and activates a topic-index question bank (format topic-index-v1).
 *
 *   build    --prepared p.jsonl --labels l.jsonl --embeddings e.jsonl --version v --out dir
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
import { EMBEDDING_DIMENSIONS, encodeSource, IndexMeta, IndexRow, INDEX_FORMAT, quantize, TopicIndex } from '../lambda/question-bank/topic-index';

const PREVIOUS_BANK_KEY = { PK: 'BANK', SK: 'PREVIOUS' } as const;
const BOARD_TOPIC_RANK = 3;
const CLEARED_SOURCES = ['triviaqa', 'quasar-t'];

interface Prepared { id: string; clue: string; answer: string; aliases: string[]; sources: SourceReference[] }
interface Label { id: string; topics: string[]; answerType: string; percentCorrect: number; displayAnswer: string; flags: string[] }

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

const sameIgnoringCaseAndSpace = (a: string, b: string) =>
  a.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim() ===
  b.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();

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

/** Picks the tagged topic whose centroid agrees with the question embedding, or -1. */
export function boardTopicFor(topicIdxs: readonly number[], similarities: Float32Array, rank = BOARD_TOPIC_RANK): number {
  const top = [...similarities.keys()].sort((a, b) => similarities[b] - similarities[a]).slice(0, rank);
  return topicIdxs.find(index => top.includes(index)) ?? -1;
}

async function build(options: Record<string, string>): Promise<void> {
  required(options, 'prepared', 'labels', 'embeddings', 'version', 'out');
  if (options.version.includes('#') || options.version.includes('/')) throw new Error('Invalid version');
  const labels = new Map<string, Label>();
  for await (const row of jsonl<Label & { error?: string }>(options.labels)) if (!('error' in row)) labels.set(row.id, row);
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
  const kept: { prepared: Prepared; label: Label; topicIdxs: number[]; vector: Float32Array }[] = [];
  for await (const prepared of jsonl<Prepared>(options.prepared)) {
    const label = labels.get(prepared.id);
    const vector = vectors.get(prepared.id);
    if (!label) { skip('unlabeled'); continue; }
    if (label.flags.length) { skip('flagged'); continue; }
    if (!vector) { skip('no-embedding'); continue; }
    const topicIdxs = [...new Set(label.topics.filter(topic => TOPIC_IDS.has(topic)))].map(topic => topicIndex.get(topic)!);
    if (!topicIdxs.length || !answerTypeIndex.has(label.answerType)) { skip('invalid-label'); continue; }
    if (questionFingerprint(prepared.clue, prepared.answer) !== prepared.id) { skip('id-mismatch'); continue; }
    kept.push({ prepared, label, topicIdxs, vector });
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
  let boardTagged = 0;
  const questions: IndexRow[] = kept.map(({ prepared, label, topicIdxs, vector }) => {
    for (let t = 0; t < topics.length; t++) {
      const centroid = centroids[t];
      let dot = 0;
      for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) dot += centroid[d] * vector[d];
      similarities[t] = dot;
    }
    const board = boardTopicFor(topicIdxs, similarities);
    if (board >= 0) boardTagged++;
    const band = bands.get(label.percentCorrect)!;
    bandCounts[band - 1]++;
    const display = label.displayAnswer?.trim();
    const answer = display && display !== prepared.answer && sameIgnoringCaseAndSpace(display, prepared.answer) ? display : prepared.answer;
    if (answer !== prepared.answer) displayChanged++;
    return [prepared.id, prepared.clue, answer, prepared.aliases, prepared.sources.map(encodeSource), topicIdxs,
      answerTypeIndex.get(label.answerType)!, band, label.percentCorrect, board];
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
    version: options.version, questions: questions.length, skipped, displayChanged, boardTagged,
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
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const current = (await db.send(new GetCommand({ TableName: options.table, Key: ACTIVE_BANK_KEY, ConsistentRead: true }))).Item;
  const pointer = {
    ...ACTIVE_BANK_KEY, status: 'ready', version: options.version, format: INDEX_FORMAT, indexPrefix: prefix,
    clearedSources: CLEARED_SOURCES, questionCount: index.questions.length, activatedAt: new Date().toISOString(),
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

const commands: Record<string, (options: Record<string, string>) => Promise<void>> = { build, stage, activate, deactivate, rollback };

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
