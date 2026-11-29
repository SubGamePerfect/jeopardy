import { randomBytes, randomInt } from 'crypto';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { BankCategory } from './generate';
import { Candidate, QuestionValue } from './selection';
import { questionFingerprint, questionRevision, QuestionRecord } from './records';

export class BankUnavailableError extends Error {
  constructor(message = 'The question bank is not available yet.') {
    super(message);
    this.name = 'BankUnavailableError';
  }
}

function validQuestion(value: unknown): value is QuestionRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && /^[a-f0-9]{64}$/.test(record.id) &&
    typeof record.revision === 'string' && /^[a-f0-9]{64}$/.test(record.revision) &&
    typeof record.clue === 'string' && !!record.clue.trim() &&
    typeof record.answer === 'string' && !!record.answer.trim() &&
    record.id === questionFingerprint(record.clue, record.answer) &&
    Array.isArray(record.aliases) && record.aliases.every(alias => typeof alias === 'string' && !!alias.trim()) &&
    record.revision === questionRevision(record.clue, record.answer, record.aliases) &&
    Array.isArray(record.sources) && record.sources.length > 0 && record.sources.every(source =>
      typeof source === 'object' && source !== null &&
      ['triviaqa', 'searchqa', 'quasar-t'].includes(source.dataset) &&
      typeof source.datasetVersion === 'string' && !!source.datasetVersion.trim() &&
      typeof source.recordId === 'string' && !!source.recordId.trim());
}

export class QuestionBank {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly sleep: (milliseconds: number) => Promise<void> =
      milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  ) {}

  async categories(): Promise<BankCategory[]> {
    const metadata = await this.db.send(new GetCommand({
      TableName: this.table, Key: { PK: 'BANK', SK: 'ACTIVE' }, ConsistentRead: true,
    }));
    const item = metadata.Item;
    if (!item || item.status !== 'ready' || !Array.isArray(item.clearedSources) ||
        !['triviaqa', 'searchqa', 'quasar-t'].every(source => item.clearedSources.includes(source)) ||
        typeof item.version !== 'string' || !item.version || item.version.includes('#')) {
      throw new BankUnavailableError();
    }
    const categories: BankCategory[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(new QueryCommand({
        TableName: this.table, KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `CATALOG#${item.version}` },
        ExclusiveStartKey: key, ConsistentRead: true,
      }));
      for (const row of page.Items ?? []) {
        if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.slug !== 'string') {
          throw new Error('Invalid question bank category');
        }
        categories.push({ id: row.id, name: row.name, slug: row.slug });
      }
      key = page.LastEvaluatedKey;
    } while (key);
    if (!categories.length) throw new BankUnavailableError('The question bank has no categories.');
    return categories.map(category => ({ ...category, id: `${item.version}#${category.id}` }));
  }

  async candidates(category: BankCategory, values: readonly QuestionValue[], userIds: string | readonly string[]): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    for (const value of values) {
      const pivot = `QUESTION#${randomBytes(32).toString('hex')}`;
      const partition = `CATEGORY#${category.id}#VALUE#${value}`;
      const rows: Record<string, unknown>[] = [];
      const read = async (operator: '>=' | '<') => {
        let key: Record<string, unknown> | undefined;
        do {
          const page = await this.db.send(new QueryCommand({
            TableName: this.table,
            KeyConditionExpression: `PK = :pk AND SK ${operator} :pivot`,
            ExpressionAttributeValues: { ':pk': partition, ':pivot': pivot },
            ExclusiveStartKey: key, ConsistentRead: true, Limit: 30 - rows.length,
          }));
          const items = page.Items ?? [];
          if (items.length > 30 - rows.length || (!items.length && page.LastEvaluatedKey)) {
            throw new Error('Invalid question bank candidate page');
          }
          rows.push(...items);
          key = page.LastEvaluatedKey;
        } while (key && rows.length < 30);
      };
      await read('>=');
      if (rows.length < 30) await read('<');
      for (const row of rows) {
        if (!validQuestion(row.question) || row.SK !== `QUESTION#${row.question.id}`) {
          throw new Error('Invalid question bank record');
        }
        candidates.push({ question: row.question, categoryId: category.id, value });
      }
    }
    const participants = [...new Set(typeof userIds === 'string' ? [userIds] : userIds)];
    if (participants.some(id => !id.trim())) throw new Error('Invalid participant identity');
    const uniqueIds = [...new Set(candidates.map(candidate => candidate.question.id))];
    const allKeys = uniqueIds.flatMap(id => [
      { PK: `QUESTION#${id}`, SK: 'GLOBAL' },
      ...participants.map(userId => ({ PK: `QUESTION#${id}`, SK: `USER#${userId}` })),
    ]);
    const history = new Map<string, { global?: number; user?: number }>();
    for (let offset = 0; offset < allKeys.length; offset += 100) {
      let keys = allKeys.slice(offset, offset + 100);
      for (let attempts = 0; keys.length; attempts++) {
        if (attempts === 5) throw new Error('Could not read question usage history');
        const result = await this.db.send(new BatchGetCommand({
          RequestItems: { [this.table]: { Keys: keys, ConsistentRead: true } },
        }));
        for (const row of result.Responses?.[this.table] ?? []) {
          if (typeof row.PK !== 'string' || typeof row.SK !== 'string' || typeof row.lastUsedAt !== 'number') {
            throw new Error('Invalid question usage history');
          }
          if (row.ttl !== undefined) {
            if (!Number.isSafeInteger(row.ttl) || row.ttl < 0) throw new Error('Invalid question usage expiry');
            if (row.ttl <= Math.floor(Date.now() / 1000)) continue;
          }
          const entry = history.get(row.PK.slice('QUESTION#'.length)) ?? {};
          if (row.SK === 'GLOBAL') entry.global = row.lastUsedAt;
          else if (participants.some(id => row.SK === `USER#${id}`)) {
            entry.user = Math.max(entry.user ?? Number.NEGATIVE_INFINITY, row.lastUsedAt);
          }
          history.set(row.PK.slice('QUESTION#'.length), entry);
        }
        keys = (result.UnprocessedKeys?.[this.table]?.Keys ?? []) as typeof keys;
        if (keys.length && attempts < 4) await this.sleep(randomInt(25 * 2 ** attempts + 1));
      }
    }
    for (const candidate of candidates) {
      const usage = history.get(candidate.question.id);
      if (usage) {
        candidate.globalLastUsedAt = usage.global;
        candidate.participantLastUsedAt = usage.user;
      }
    }
    return candidates;
  }
}
