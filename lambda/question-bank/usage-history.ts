import { randomInt } from 'crypto';
import { BatchGetCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export interface QuestionUsage {
  global?: number;
  user?: number;
}

/** Reads GLOBAL and per-participant last-use timestamps for the given question ids. */
export async function readUsageHistory(
  db: DynamoDBDocumentClient,
  table: string,
  questionIds: readonly string[],
  participantIds: readonly string[],
  sleep: (milliseconds: number) => Promise<void> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
): Promise<Map<string, QuestionUsage>> {
  const participants = [...new Set(participantIds)];
  if (participants.some(id => !id.trim())) throw new Error('Invalid participant identity');
  const allKeys = [...new Set(questionIds)].flatMap(id => [
    { PK: `QUESTION#${id}`, SK: 'GLOBAL' },
    ...participants.map(userId => ({ PK: `QUESTION#${id}`, SK: `USER#${userId}` })),
  ]);
  const history = new Map<string, QuestionUsage>();
  for (let offset = 0; offset < allKeys.length; offset += 100) {
    let keys = allKeys.slice(offset, offset + 100);
    for (let attempts = 0; keys.length; attempts++) {
      if (attempts === 5) throw new Error('Could not read question usage history');
      const result = await db.send(new BatchGetCommand({
        RequestItems: { [table]: { Keys: keys, ConsistentRead: true } },
      }));
      for (const row of result.Responses?.[table] ?? []) {
        if (typeof row.PK !== 'string' || typeof row.SK !== 'string' || typeof row.lastUsedAt !== 'number') {
          throw new Error('Invalid question usage history');
        }
        if (row.ttl !== undefined) {
          if (!Number.isSafeInteger(row.ttl) || row.ttl < 0) throw new Error('Invalid question usage expiry');
          if (row.ttl <= Math.floor(Date.now() / 1000)) continue;
        }
        const id = row.PK.slice('QUESTION#'.length);
        const entry = history.get(id) ?? {};
        if (row.SK === 'GLOBAL') entry.global = row.lastUsedAt;
        else if (participants.some(userId => row.SK === `USER#${userId}`)) {
          entry.user = Math.max(entry.user ?? Number.NEGATIVE_INFINITY, row.lastUsedAt);
        }
        history.set(id, entry);
      }
      keys = (result.UnprocessedKeys?.[table]?.Keys ?? []) as typeof keys;
      if (keys.length && attempts < 4) await sleep(randomInt(25 * 2 ** attempts + 1));
    }
  }
  return history;
}
