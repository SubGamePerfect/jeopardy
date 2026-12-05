import { Dataset, DATASETS, questionFingerprint, questionRevision, QuestionRecord, SourceReference } from './records';
import { QuestionValue, QUESTION_VALUES } from './selection';

export const INDEX_FORMAT = 'topic-index-v1';
export const EMBEDDING_DIMENSIONS = 256;

/**
 * Compact question row: [id, clue, answer, aliases, sources, topicIndexes, answerTypeIndex, band, percentCorrect,
 * boardTopicIndex, era, audienceIndex]. The last two are optional (older indexes have 10 columns); era is a decade
 * such as 2010 or 0 for timeless knowledge, and audienceIndex is -1 when unlabeled.
 */
export type IndexRow = [string, string, string, string[], string[], number[], number, number, number, number, number?, number?];

export type Audience = 'school' | 'pop-culture' | 'specialist';
export const AUDIENCES: readonly Audience[] = ['school', 'pop-culture', 'specialist'];

export interface IndexMeta {
  format: typeof INDEX_FORMAT;
  version: string;
  dimensions: number;
  topics: string[];
  answerTypes: string[];
  questions: IndexRow[];
}

export interface IndexedQuestion {
  record: QuestionRecord;
  topics: string[];
  answerType: string;
  value: QuestionValue;
  percentCorrect: number;
  /** Topic whose board pool this question belongs to, if its tag agrees with its embedding. */
  boardTopic?: string;
  /** Decade the knowledge belongs to (e.g. 2010); absent for timeless or unlabeled questions. */
  era?: number;
  audience?: Audience;
}

export interface SearchOptions {
  topics?: readonly string[];
  answerTypes?: readonly string[];
  exclude?: ReadonlySet<string>;
  limit: number;
}

export interface SearchHit {
  question: IndexedQuestion;
  score: number;
}

export class InvalidIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidIndexError';
  }
}

/** Normalized answer and alias strings; questions sharing any key have the same answer. */
export function answerKeys(record: { answer: string; aliases: readonly string[] }): string[] {
  return [record.answer, ...record.aliases]
    .map(text => text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('en-US')
      .replace(/^(the|a|an)\s+/u, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim())
    .filter(Boolean);
}

export function quantize(vector: readonly number[]): Int8Array {
  if (vector.length !== EMBEDDING_DIMENSIONS || vector.some(value => !Number.isFinite(value))) {
    throw new Error('Invalid embedding vector');
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!norm) throw new Error('Embedding vector has zero length');
  return Int8Array.from(vector, value => Math.max(-127, Math.min(127, Math.round(value / norm * 127))));
}

export function encodeSource(source: SourceReference): string {
  return [source.dataset, source.datasetVersion, source.recordId].join('|');
}

function decodeSource(value: unknown): SourceReference {
  if (typeof value !== 'string') throw new InvalidIndexError('Invalid source reference');
  const [dataset, datasetVersion, ...rest] = value.split('|');
  const recordId = rest.join('|');
  if (!DATASETS.includes(dataset as Dataset) || !datasetVersion || !recordId) {
    throw new InvalidIndexError('Invalid source reference');
  }
  return { dataset: dataset as Dataset, datasetVersion, recordId };
}

const isText = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

export class TopicIndex {
  readonly questions: IndexedQuestion[];
  private readonly vectors: Int8Array;
  private readonly byId = new Map<string, number>();
  private readonly boardPools = new Map<string, number[]>();

  private constructor(readonly version: string, readonly topicIds: readonly string[], questions: IndexedQuestion[], vectors: Int8Array) {
    this.questions = questions;
    this.vectors = vectors;
    questions.forEach((question, index) => {
      this.byId.set(question.record.id, index);
      if (question.boardTopic) {
        const pool = this.boardPools.get(question.boardTopic) ?? [];
        pool.push(index);
        this.boardPools.set(question.boardTopic, pool);
      }
    });
  }

  static decode(meta: unknown, vectorBytes: Uint8Array): TopicIndex {
    if (typeof meta !== 'object' || meta === null) throw new InvalidIndexError('Invalid index metadata');
    const data = meta as Partial<IndexMeta>;
    if (data.format !== INDEX_FORMAT || !isText(data.version) || data.version.includes('#') ||
        data.dimensions !== EMBEDDING_DIMENSIONS || !Array.isArray(data.topics) || !Array.isArray(data.answerTypes) ||
        !Array.isArray(data.questions) || !data.questions.length ||
        !data.topics.every(isText) || !data.answerTypes.every(isText)) {
      throw new InvalidIndexError('Invalid index metadata');
    }
    if (vectorBytes.byteLength !== data.questions.length * EMBEDDING_DIMENSIONS) {
      throw new InvalidIndexError('Index vectors do not match questions');
    }
    const topics = data.topics;
    const answerTypes = data.answerTypes;
    const seen = new Set<string>();
    const questions = data.questions.map((row): IndexedQuestion => {
      if (!Array.isArray(row) || (row.length !== 10 && row.length !== 12)) throw new InvalidIndexError('Invalid index row');
      const [id, clue, answer, aliases, sources, topicIndexes, answerTypeIndex, band, percentCorrect, boardTopicIndex,
        era = 0, audienceIndex = -1] = row;
      if (!isText(clue) || !isText(answer) || id !== questionFingerprint(clue, answer) || seen.has(id) ||
          !Array.isArray(aliases) || !aliases.every(isText) || !Array.isArray(sources) || !sources.length ||
          !Array.isArray(topicIndexes) || !topicIndexes.length ||
          !topicIndexes.every(index => Number.isInteger(index) && index >= 0 && index < topics.length) ||
          !Number.isInteger(answerTypeIndex) || answerTypeIndex < 0 || answerTypeIndex >= answerTypes.length ||
          !Number.isInteger(band) || band < 1 || band > 5 ||
          !Number.isInteger(percentCorrect) || percentCorrect < 0 || percentCorrect > 100 ||
          !Number.isInteger(boardTopicIndex) || boardTopicIndex < -1 || boardTopicIndex >= topics.length ||
          !Number.isInteger(era) || (era !== 0 && (era < 1000 || era > 2100 || era % 10 !== 0)) ||
          !Number.isInteger(audienceIndex) || audienceIndex < -1 || audienceIndex >= AUDIENCES.length) {
        throw new InvalidIndexError('Invalid index row');
      }
      seen.add(id);
      return {
        record: { id, revision: questionRevision(clue, answer, aliases), clue, answer, aliases, sources: sources.map(decodeSource) },
        topics: topicIndexes.map(index => topics[index]),
        answerType: answerTypes[answerTypeIndex],
        value: QUESTION_VALUES[band - 1],
        percentCorrect,
        ...(boardTopicIndex >= 0 ? { boardTopic: topics[boardTopicIndex] } : {}),
        ...(era ? { era } : {}),
        ...(audienceIndex >= 0 ? { audience: AUDIENCES[audienceIndex] } : {}),
      };
    });
    const vectors = new Int8Array(vectorBytes.buffer, vectorBytes.byteOffset, vectorBytes.byteLength);
    return new TopicIndex(data.version, topics, questions, vectors);
  }

  get(id: string): IndexedQuestion | undefined {
    const index = this.byId.get(id);
    return index === undefined ? undefined : this.questions[index];
  }

  /** Cosine similarity of two indexed questions' embeddings, or 0 when either is unknown. */
  similarity(a: string, b: string): number {
    const first = this.byId.get(a);
    const second = this.byId.get(b);
    if (first === undefined || second === undefined) return 0;
    let dot = 0;
    for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) {
      dot += this.vectors[first * EMBEDDING_DIMENSIONS + d] * this.vectors[second * EMBEDDING_DIMENSIONS + d];
    }
    return dot / (127 * 127);
  }

  /** Questions whose verified primary topic is `topic`. */
  boardPool(topic: string): readonly IndexedQuestion[] {
    return (this.boardPools.get(topic) ?? []).map(index => this.questions[index]);
  }

  /** Hybrid ranking: embedding cosine plus small bonuses for matching topic tags and answer types. */
  search(query: Int8Array, options: SearchOptions): SearchHit[] {
    if (query.length !== EMBEDDING_DIMENSIONS) throw new Error('Invalid query vector');
    if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error('Invalid search limit');
    const topicBonus = new Map<string, number>();
    (options.topics ?? []).forEach((topic, rank) => topicBonus.set(topic, Math.max(topicBonus.get(topic) ?? 0, 0.1 - rank * 0.02)));
    const answerTypes = new Set(options.answerTypes ?? []);
    const scale = 127 * 127;
    const hits: SearchHit[] = [];
    let floor = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < this.questions.length; index++) {
      const question = this.questions[index];
      if (options.exclude?.has(question.record.id)) continue;
      const offset = index * EMBEDDING_DIMENSIONS;
      let dot = 0;
      for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) dot += query[d] * this.vectors[offset + d];
      let score = dot / scale;
      let bonus = 0;
      question.topics.forEach((topic, position) => {
        bonus = Math.max(bonus, (topicBonus.get(topic) ?? 0) * (position === 0 ? 1 : 0.6));
      });
      score += bonus + (answerTypes.has(question.answerType) ? 0.03 : 0);
      if (score <= floor) continue;
      hits.push({ question, score });
      if (hits.length > options.limit * 2) {
        hits.sort((a, b) => b.score - a.score);
        hits.length = options.limit;
        floor = hits[hits.length - 1].score;
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, options.limit);
  }
}
