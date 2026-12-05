import { gunzipSync } from 'zlib';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BankCategory } from './generate';
import { BankUnavailableError } from './store';
import { screenQuestion } from './answer-screen';
import { ModelClient } from './bedrock';
import { nameTimeHint, withinTimeRange } from './contract';
import { bandFor, Candidate, Difficulty, partyPenalty, QuestionValue, QUESTION_VALUES } from './selection';
import { answerKeys, IndexedQuestion, INDEX_FORMAT, TopicIndex } from './topic-index';
import { topicById } from './taxonomy';
import { QuestionUsage, readUsageHistory } from './usage-history';

export const ACTIVE_BANK_KEY = { PK: 'BANK', SK: 'ACTIVE' } as const;
const POINTER_TTL_MS = 30_000;
const EXCLUSION_TTL_MS = 60_000;
const BOARD_SAMPLE_PER_VALUE = 12;
const MIN_BOARD_QUESTIONS_PER_VALUE = 3;

export interface ActiveBankPointer {
  version: string;
  indexPrefix: string;
}

/** DynamoDB ConditionCheck that pins a write to the active topic-index version. */
export function activeBankConditionCheck(table: string, version: string) {
  return {
    TableName: table, Key: ACTIVE_BANK_KEY,
    ConditionExpression: '#status = :ready AND #version = :version AND #format = :format',
    ExpressionAttributeNames: { '#status': 'status', '#version': 'version', '#format': 'format' },
    ExpressionAttributeValues: { ':ready': 'ready', ':version': version, ':format': INDEX_FORMAT },
  };
}

export interface IndexStore {
  load(pointer: ActiveBankPointer): Promise<TopicIndex>;
}

export class S3IndexStore implements IndexStore {
  constructor(private readonly s3: S3Client, private readonly bucket: string) {}

  private async read(key: string): Promise<Uint8Array> {
    const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!object.Body) throw new Error(`Index object ${key} is empty`);
    return object.Body.transformToByteArray();
  }

  async load(pointer: ActiveBankPointer): Promise<TopicIndex> {
    const [meta, vectors] = await Promise.all([
      this.read(`${pointer.indexPrefix}meta.json.gz`),
      this.read(`${pointer.indexPrefix}vectors.i8`),
    ]);
    const index = TopicIndex.decode(JSON.parse(gunzipSync(meta).toString('utf8')), vectors);
    if (index.version !== pointer.version) throw new Error('Index version does not match the active pointer');
    return index;
  }
}

export interface RankedCandidate extends Candidate {
  indexed: IndexedQuestion;
}

function bandDistance(a: QuestionValue, b: QuestionValue): number {
  return Math.abs(a - b) / 100;
}

export class TopicBank {
  private pointer?: { value: ActiveBankPointer; checkedAt: number };
  private index?: Promise<TopicIndex>;
  private indexVersion?: string;
  private excluded?: { ids: Set<string>; loadedAt: number };

  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly store: IndexStore,
    private readonly options: {
      now?: () => number;
      random?: (upperExclusive: number) => number;
      sleep?: (milliseconds: number) => Promise<void>;
      /** Model used to audit generated boards for giveaways and ambiguity; deterministic checks run without it. */
      auditModel?: ModelClient;
    } = {},
  ) {}

  get auditModel(): ModelClient | undefined {
    return this.options.auditModel;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private random(upper: number): number {
    return this.options.random ? this.options.random(upper) : Math.floor(Math.random() * upper);
  }

  private async activePointer(): Promise<ActiveBankPointer> {
    if (this.pointer && this.now() - this.pointer.checkedAt < POINTER_TTL_MS) return this.pointer.value;
    const { Item: item } = await this.db.send(new GetCommand({ TableName: this.table, Key: ACTIVE_BANK_KEY, ConsistentRead: true }));
    if (!item || item.status !== 'ready' || item.format !== INDEX_FORMAT || typeof item.version !== 'string' ||
        !item.version || item.version.includes('#') || typeof item.indexPrefix !== 'string' || !item.indexPrefix.endsWith('/')) {
      throw new BankUnavailableError();
    }
    const value = { version: item.version, indexPrefix: item.indexPrefix };
    this.pointer = { value, checkedAt: this.now() };
    return value;
  }

  async active(): Promise<TopicIndex> {
    const pointer = await this.activePointer();
    if (!this.index || this.indexVersion !== pointer.version) {
      this.indexVersion = pointer.version;
      this.index = this.store.load(pointer);
      this.index.catch(() => {
        if (this.indexVersion === pointer.version) this.index = undefined;
      });
    }
    return this.index;
  }

  /** Question ids removed after player reports or operator review. */
  async exclusions(): Promise<Set<string>> {
    if (this.excluded && this.now() - this.excluded.loadedAt < EXCLUSION_TTL_MS) return this.excluded.ids;
    const ids = new Set<string>();
    let key: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(new QueryCommand({
        TableName: this.table, KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': 'EXCLUDED' }, ExclusiveStartKey: key,
      }));
      for (const row of page.Items ?? []) {
        if (typeof row.SK === 'string' && row.SK.startsWith('QUESTION#')) ids.add(row.SK.slice('QUESTION#'.length));
      }
      key = page.LastEvaluatedKey;
    } while (key);
    this.excluded = { ids, loadedAt: this.now() };
    return ids;
  }

  async history(ids: readonly string[], userIds: readonly string[]): Promise<Map<string, QuestionUsage>> {
    return readUsageHistory(this.db, this.table, ids, userIds, this.options.sleep);
  }

  /** Board-ready topics: every value band has enough verified questions. */
  async categories(): Promise<BankCategory[]> {
    const index = await this.active();
    const categories: BankCategory[] = [];
    for (const topicId of index.topicIds) {
      const topic = topicById(topicId);
      if (!topic) continue;
      const pool = index.boardPool(topicId);
      const ready = pool.length >= 15 && QUESTION_VALUES.every(value =>
        pool.filter(question => bandDistance(question.value, value) <= 1).length >= MIN_BOARD_QUESTIONS_PER_VALUE);
      if (ready) {
        const labeled = pool.some(question => question.audience !== undefined);
        const popular = pool.filter(question => question.audience === 'pop-culture' || (question.era ?? 0) >= 2000).length;
        categories.push({
          id: `${index.version}#${topicId}`, name: topic.label, slug: topicId.replace(/\./g, '-'), group: topic.group,
          ...(labeled ? { popularShare: popular / pool.length } : {}),
        });
      }
    }
    if (categories.length < 5) throw new BankUnavailableError('The question bank has too few board-ready topics.');
    return categories;
  }

  async candidates(
    category: BankCategory, values: readonly QuestionValue[], userIds: string | readonly string[], difficulty: Difficulty = 'party',
  ): Promise<Candidate[]> {
    const index = await this.active();
    const [version, topicId] = category.id.split('#');
    if (version !== index.version || !topicId) throw new Error('Category belongs to another question bank version');
    const excluded = await this.exclusions();
    // A topic named for a period ("20th Century Events") drops clues whose years or labeled era fall outside it;
    // clues with neither stay, since most of the pool has no era label.
    const range = nameTimeHint(topicById(topicId)?.label ?? category.name);
    const inRange = (question: IndexedQuestion) => !range || withinTimeRange({ ...question.record, era: question.era }, range) ||
      (question.era === undefined && !/\b(?:1[5-9]\d{2}|20\d{2})\b/.test(`${question.record.clue} ${question.record.answer}`));
    const pool = index.boardPool(topicId).filter(question =>
      !excluded.has(question.record.id) && !screenQuestion(question.record) && inRange(question));
    const chosen: Candidate[] = [];
    // Samples never share an answer, so the board cannot repeat one within a category.
    const answers = new Set<string>();
    for (const value of values) {
      const band = bandFor(value, difficulty);
      const ranked = pool.filter(question => bandDistance(question.value, band) <= 1)
        .map(question => ({
          question,
          order: bandDistance(question.value, band) * 2 + this.random(1_000_000) / 1_000_000 + partyPenalty(question, difficulty),
        }));
      ranked.sort((a, b) => a.order - b.order);
      const fresh = ranked.filter(item => !answerKeys(item.question.record).some(key => answers.has(key)));
      const exact = fresh.filter(item => item.question.value === band);
      const sample = (exact.length >= MIN_BOARD_QUESTIONS_PER_VALUE ? exact : fresh).slice(0, BOARD_SAMPLE_PER_VALUE);
      for (const { question } of sample) {
        if (answerKeys(question.record).some(key => answers.has(key))) continue;
        answerKeys(question.record).forEach(key => answers.add(key));
        chosen.push({ question: question.record, categoryId: category.id, value });
      }
    }
    const participants = typeof userIds === 'string' ? [userIds] : userIds;
    const usage = await this.history(chosen.map(candidate => candidate.question.id), participants);
    for (const candidate of chosen) {
      const entry = usage.get(candidate.question.id);
      if (entry) {
        candidate.globalLastUsedAt = entry.global;
        candidate.participantLastUsedAt = entry.user;
      }
    }
    return chosen;
  }
}
