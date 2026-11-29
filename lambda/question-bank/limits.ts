import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export class RateLimitError extends Error {
  constructor(readonly scope: 'user' | 'global') {
    super(scope === 'user' ? 'Daily generation limit reached.' : 'Generation is temporarily unavailable.');
    this.name = 'RateLimitError';
  }
}

const isConditionFailure = (error: unknown) => error instanceof Error && error.name === 'ConditionalCheckFailedException';

/** Counts one generation against the per-user and global daily limits (UTC days). */
export async function consumeGenerationQuota(
  db: DynamoDBDocumentClient,
  table: string,
  userId: string,
  limits: { perUser: number; global: number },
  now = Date.now(),
): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  const ttl = Math.floor(now / 1000) + 2 * 24 * 3600;
  const consume = async (pk: string, max: number) => db.send(new UpdateCommand({
    TableName: table, Key: { PK: pk, SK: `DAY#${day}` },
    UpdateExpression: 'ADD #count :one SET #ttl = :ttl',
    ConditionExpression: 'attribute_not_exists(#count) OR #count < :max',
    ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl' },
    ExpressionAttributeValues: { ':one': 1, ':max': max, ':ttl': ttl },
  }));
  try {
    await consume(`LIMIT#USER#${userId}`, limits.perUser);
  } catch (error) {
    if (isConditionFailure(error)) throw new RateLimitError('user');
    throw error;
  }
  try {
    await consume('LIMIT#GLOBAL', limits.global);
  } catch (error) {
    if (isConditionFailure(error)) throw new RateLimitError('global');
    throw error;
  }
}

export const REPORT_REASONS = ['wrong-answer', 'unclear', 'offensive', 'outdated', 'wrong-category', 'other'] as const;
export type ReportReason = typeof REPORT_REASONS[number];

/**
 * Records one report per user and question. The reporter never sees the question again, and
 * it is excluded for everyone once `threshold` distinct users have reported it.
 */
export async function reportQuestion(
  db: DynamoDBDocumentClient,
  table: string,
  input: { questionId: string; userId: string; reason: ReportReason; threshold: number },
  now = Date.now(),
): Promise<{ excluded: boolean; duplicate: boolean }> {
  const { questionId, userId, reason, threshold } = input;
  try {
    await db.send(new PutCommand({
      TableName: table, Item: { PK: `REPORT#${questionId}`, SK: `USER#${userId}`, reason, reportedAt: now },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
  } catch (error) {
    if (isConditionFailure(error)) return { excluded: false, duplicate: true };
    throw error;
  }
  await db.send(new UpdateCommand({
    TableName: table, Key: { PK: `QUESTION#${questionId}`, SK: `USER#${userId}` },
    UpdateExpression: 'SET lastUsedAt = :now', ExpressionAttributeValues: { ':now': now },
  }));
  const summary = await db.send(new UpdateCommand({
    TableName: table, Key: { PK: `REPORT#${questionId}`, SK: 'SUMMARY' },
    UpdateExpression: 'ADD reporters :one, #reasons :reason SET lastReportedAt = :now',
    ExpressionAttributeNames: { '#reasons': 'reasons' },
    ExpressionAttributeValues: { ':one': 1, ':reason': new Set([reason]), ':now': now },
    ReturnValues: 'UPDATED_NEW',
  }));
  const reporters = summary.Attributes?.reporters;
  if (typeof reporters === 'number' && reporters >= threshold) {
    await db.send(new PutCommand({
      TableName: table, Item: { PK: 'EXCLUDED', SK: `QUESTION#${questionId}`, source: 'reports', reporters, excludedAt: now },
    }));
    return { excluded: true, duplicate: false };
  }
  return { excluded: false, duplicate: false };
}
