import { createHash } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { BankCategory } from './generate';
import { BankItem, CuratedQuestion, DatasetClearance, preparePublication } from './publication';

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value !== 'object') throw new Error('Unsupported publication value');
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function manifest(items: readonly BankItem[], activation: BankItem): string {
  const sorted = [...items].sort((a, b) => a.PK < b.PK ? -1 : a.PK > b.PK ? 1 :
    a.SK < b.SK ? -1 : a.SK > b.SK ? 1 : 0);
  return createHash('sha256').update(canonical({ items: sorted, activation })).digest('hex');
}

async function putImmutable(
  ddb: DynamoDBDocumentClient, tableName: string, item: BankItem,
): Promise<void> {
  try {
    await ddb.send(new PutCommand({
      TableName: tableName, Item: item, ConditionExpression: 'attribute_not_exists(PK)',
    }));
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException') throw error;
    const existing = await ddb.send(new GetCommand({
      TableName: tableName, Key: { PK: item.PK, SK: item.SK }, ConsistentRead: true,
    }));
    if (!existing.Item || !isDeepStrictEqual(existing.Item, item)) {
      throw new Error('Published bank version conflicts with existing data');
    }
  }
}

export async function stageQuestionBank(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  version: string,
  clearances: readonly DatasetClearance[],
  categories: readonly BankCategory[],
  questions: readonly CuratedQuestion[],
  preparation?: 'machine',
): Promise<{ version: string; manifestHash: string; itemCount: number }> {
  if (!tableName) throw new Error('Question bank table is required');
  const publication = preparePublication(version, clearances, categories, questions, preparation);
  const manifestHash = manifest(publication.items, publication.activation);
  const key = { PK: `BANK_VERSION#${version}`, SK: 'META' };
  try {
    await ddb.send(new PutCommand({
      TableName: tableName,
      Item: { ...key, status: 'staging', manifestHash, itemCount: publication.items.length },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException') throw error;
    const existing = await ddb.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
    if (!existing.Item || existing.Item.manifestHash !== manifestHash ||
        existing.Item.itemCount !== publication.items.length ||
        !['staging', 'staged'].includes(existing.Item.status)) {
      throw new Error('Bank version already belongs to a different publication');
    }
  }
  for (let offset = 0; offset < publication.items.length; offset += 16) {
    await Promise.all(publication.items.slice(offset, offset + 16).map(item => putImmutable(ddb, tableName, item)));
  }
  await ddb.send(new UpdateCommand({
    TableName: tableName, Key: key,
    UpdateExpression: 'SET #status = :staged',
    ConditionExpression: 'manifestHash = :hash AND itemCount = :count AND (#status = :staging OR #status = :staged)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: {
      ':hash': manifestHash, ':count': publication.items.length, ':staging': 'staging', ':staged': 'staged',
    },
  }));
  return { version, manifestHash, itemCount: publication.items.length };
}

export async function activateQuestionBank(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  version: string,
  clearances: readonly DatasetClearance[],
  categories: readonly BankCategory[],
  questions: readonly CuratedQuestion[],
  expectedActiveVersion: string | null,
  preparation?: 'machine',
): Promise<void> {
  if (!tableName || (expectedActiveVersion !== null &&
      (!expectedActiveVersion.trim() || expectedActiveVersion.includes('#')))) {
    throw new Error('Invalid bank activation');
  }
  const publication = preparePublication(version, clearances, categories, questions, preparation);
  const manifestHash = manifest(publication.items, publication.activation);
  await ddb.send(new TransactWriteCommand({
    TransactItems: [
      { ConditionCheck: {
        TableName: tableName, Key: { PK: `BANK_VERSION#${version}`, SK: 'META' },
        ConditionExpression: '#status = :staged AND manifestHash = :hash AND itemCount = :count',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':staged': 'staged', ':hash': manifestHash, ':count': publication.items.length },
      } },
      { Put: {
        TableName: tableName, Item: publication.activation,
        ConditionExpression: expectedActiveVersion === null ? 'attribute_not_exists(PK)' : '#version = :expected',
        ...(expectedActiveVersion === null ? {} : {
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':expected': expectedActiveVersion },
        }),
      } },
    ],
  }));
}
