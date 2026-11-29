import { createHash } from 'crypto';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export async function consumeQuickRateLimit(
  ddb: DynamoDBDocumentClient, table: string, operation: 'create' | 'join',
  sourceIp: string, now: number,
): Promise<boolean> {
  if (!table || !['create', 'join'].includes(operation) || typeof sourceIp !== 'string' ||
      !sourceIp || sourceIp.length > 64 || !Number.isSafeInteger(now) || now < 0) {
    throw new Error('Invalid quick game rate-limit request');
  }
  const bucket = Math.floor(now / 60000);
  const digest = createHash('sha256').update(sourceIp).digest('hex');
  try {
    await ddb.send(new UpdateCommand({
      TableName: table, Key: { PK: `QUICK_RATE#${operation}#${bucket}#${digest}`, SK: 'META' },
      UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :one, #ttl = :ttl',
      ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
      ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':zero': 0, ':one': 1, ':limit': operation === 'create' ? 10 : 40,
        ':ttl': (bucket + 3) * 60,
      },
    }));
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}
