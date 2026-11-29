import { createHash } from 'crypto';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { assignSlots } from './assignment';
import { checkFit, interpretSeed, ModelClient, SeedProfile } from './bedrock';
import { Candidate, QuestionValue } from './selection';
import { topicById } from './taxonomy';
import { TopicBank } from './topic-bank';
import { answerKeys, IndexedQuestion, quantize, SearchHit } from './topic-index';
import { QuestionUsage } from './usage-history';

const PROFILE_VERSION = 'v1';
const PROFILE_TTL_SECONDS = 30 * 24 * 3600;
const SEARCH_LIMIT = 150;
const FIT_LIMIT = 40;
const FIT_BATCH = 20;
const MIN_SCORE = 0.2;
const MISSING_COST = 10_000;
const RECENT_GLOBAL_MS = 90 * 24 * 3600 * 1000;

export interface SeedRequest {
  name: string;
  values: readonly QuestionValue[];
  userIds: readonly string[];
  excludedIds: ReadonlySet<string>;
  examples?: readonly { clue: string; answer: string }[];
  /** Re-assign values by estimated difficulty after selection (new categories only). */
  orderByDifficulty?: boolean;
}

export interface SeedResult {
  profile: SeedProfile;
  categoryId: string;
  bankVersion: string;
  selected: Candidate[];
  missing: QuestionValue[];
  suggestions: string[];
}

export function seedKey(name: string, examples: readonly { clue: string; answer: string }[] = []): string {
  const normalized = name.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}&']+/gu, ' ').trim();
  return createHash('sha256').update(JSON.stringify([normalized, examples.map(example => [example.clue, example.answer])])).digest('hex');
}

export class SeedMapper {
  constructor(
    private readonly bank: TopicBank,
    private readonly model: ModelClient,
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly options: { now?: () => number; random?: () => number } = {},
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Interprets and embeds a seed once, caching the result in DynamoDB. */
  async profile(name: string, examples: readonly { clue: string; answer: string }[] = []):
    Promise<{ profile: SeedProfile; vector: Int8Array }> {
    const key = { PK: `SEED#${seedKey(name, examples)}`, SK: `PROFILE#${PROFILE_VERSION}` };
    const cached = (await this.db.send(new GetCommand({ TableName: this.table, Key: key }))).Item;
    if (cached?.profile && typeof cached.vector === 'string' &&
        (typeof cached.ttl !== 'number' || cached.ttl > Math.floor(this.now() / 1000))) {
      const bytes = Buffer.from(cached.vector, 'base64');
      return { profile: cached.profile as SeedProfile, vector: new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    }
    const profile = await interpretSeed(this.model, name, examples);
    const vector = quantize(await this.model.embed(`${name}: ${profile.description}`));
    await this.db.send(new PutCommand({
      TableName: this.table,
      Item: { ...key, profile, vector: Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64'),
        ttl: Math.floor(this.now() / 1000) + PROFILE_TTL_SECONDS },
    }));
    return { profile, vector };
  }

  async map(request: SeedRequest): Promise<SeedResult> {
    const name = request.name.trim();
    if (!name || !request.values.length) throw new Error('A category name and values are required');
    const [index, excluded, { profile, vector }] = await Promise.all([
      this.bank.active(), this.bank.exclusions(), this.profile(name, request.examples),
    ]);
    const categoryId = `${index.version}#seed:${seedKey(name)}`;
    const suggestions = profile.topics.map(topic => topicById(topic)?.label).filter((label): label is string => !!label);
    const result = (selected: Candidate[], missing: QuestionValue[]): SeedResult =>
      ({ profile, categoryId, bankVersion: index.version, selected, missing, suggestions });
    if (profile.kind === 'wordplay') return result([], [...request.values]);

    const exclude = new Set([...excluded, ...request.excludedIds]);
    const hits = index.search(vector, { topics: profile.topics, answerTypes: profile.answerTypes, exclude, limit: SEARCH_LIMIT })
      .filter(hit => hit.score >= MIN_SCORE);
    const usage = await this.bank.history(hits.map(hit => hit.question.record.id), request.userIds);
    const shortlist = this.shortlist(hits, usage, request.values, request.examples ?? []);
    const accepted = new Set<string>();
    const batches: IndexedQuestion[][] = [];
    for (let offset = 0; offset < shortlist.length; offset += FIT_BATCH) batches.push(shortlist.slice(offset, offset + FIT_BATCH));
    const fit = (batch: IndexedQuestion[]) => checkFit(this.model, { name, description: profile.description },
      batch.map(question => ({ id: question.record.id, clue: question.record.clue, answer: question.record.answer })));
    const verdicts = await Promise.all(batches.map(batch => fit(batch).catch(() => fit(batch)).catch(error => {
      console.warn('Fit check failed; rejecting batch', { error: error instanceof Error ? error.message : error });
      return new Set<string>();
    })));
    verdicts.forEach(set => set.forEach(id => accepted.add(id)));
    const pool = shortlist.filter(question => accepted.has(question.record.id));
    return this.assign(pool, usage, request, categoryId, result);
  }

  /** Picks the most relevant questions per requested value, preferring ones the players have not seen. */
  private shortlist(
    hits: readonly SearchHit[], usage: Map<string, QuestionUsage>, values: readonly QuestionValue[],
    existing: readonly { answer: string }[],
  ): IndexedQuestion[] {
    const seenByPlayers = (hit: SearchHit) => usage.get(hit.question.record.id)?.user !== undefined;
    const lists = values.map(value => hits
      .filter(hit => Math.abs(hit.question.value - value) <= 100)
      .sort((a, b) => Number(seenByPlayers(a)) - Number(seenByPlayers(b)) || b.score - a.score));
    const picked = new Map<string, IndexedQuestion>();
    const answers = new Set(existing.flatMap(item => answerKeys({ answer: item.answer, aliases: [] })));
    const limit = Math.min(FIT_LIMIT, Math.max(12, values.length * 8));
    // One question per answer, so a category never asks for the same thing twice.
    const add = (hit: SearchHit) => {
      const keys = answerKeys(hit.question.record);
      if (picked.has(hit.question.record.id) || keys.some(key => answers.has(key))) return;
      keys.forEach(key => answers.add(key));
      picked.set(hit.question.record.id, hit.question);
    };
    for (let round = 0; picked.size < limit && lists.some(list => list.length > round); round++) {
      for (const list of lists) {
        const hit = list[round];
        if (hit && picked.size < limit) add(hit);
      }
    }
    for (const hit of hits) {
      if (picked.size >= limit) break;
      if (!seenByPlayers(hit)) add(hit);
    }
    return [...picked.values()];
  }

  private assign(
    pool: readonly IndexedQuestion[],
    usage: Map<string, QuestionUsage>,
    request: SeedRequest,
    categoryId: string,
    result: (selected: Candidate[], missing: QuestionValue[]) => SeedResult,
  ): SeedResult {
    const values = request.values;
    const random = this.options.random ?? Math.random;
    const jitter = pool.map(() => random());
    const now = this.now();
    // Real candidates first, then one placeholder per slot that marks it as unfilled.
    const assignment = assignSlots(values.length, pool.length + values.length, (slot, index) => {
      if (index >= pool.length) return MISSING_COST;
      const question = pool[index];
      const distance = Math.abs(question.value - values[slot]) / 100;
      if (distance > 1) return undefined;
      const entry = usage.get(question.record.id);
      const globalAge = entry?.global === undefined ? Infinity : now - entry.global;
      return distance * 10 +
        (entry?.user !== undefined ? 1000 : 0) +
        (globalAge < RECENT_GLOBAL_MS ? 5 * (1 - globalAge / RECENT_GLOBAL_MS) : 0) +
        index / Math.max(pool.length, 1) * 4 + jitter[index] * 3;
    });
    if (!assignment) throw new Error('Seed assignment failed');
    const filled = assignment.map((index, slot) => ({ slot, question: index < pool.length ? pool[index] : undefined }));
    const chosen = filled.filter((item): item is { slot: number; question: IndexedQuestion } => !!item.question);
    const missing = filled.filter(item => !item.question).map(item => values[item.slot]);
    let slotValues = chosen.map(item => values[item.slot]);
    if (request.orderByDifficulty) {
      slotValues = [...slotValues].sort((a, b) => a - b);
      chosen.sort((a, b) => b.question.percentCorrect - a.question.percentCorrect);
    }
    const selected = chosen.map(({ question }, position): Candidate => {
      const entry = usage.get(question.record.id);
      return {
        question: question.record, categoryId, value: slotValues[position],
        ...(entry?.global !== undefined ? { globalLastUsedAt: entry.global } : {}),
        ...(entry?.user !== undefined ? { participantLastUsedAt: entry.user } : {}),
      };
    });
    return result(selected, missing);
  }
}
