import { randomBytes } from 'crypto';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { BankCategory } from './generate';
import { Candidate, QuestionValue } from './selection';
import { questionFingerprint, questionRevision, QuestionRecord } from './records';
import { readUsageHistory } from './usage-history';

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
    const participants = typeof userIds === 'string' ? [userIds] : userIds;
    const history = await readUsageHistory(this.db, this.table, candidates.map(candidate => candidate.question.id), participants, this.sleep);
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
