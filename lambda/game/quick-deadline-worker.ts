import { SQSEvent, SQSBatchResponse } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { processQuickDeadline } from './quick-deadline';
import { QUICK_TIMING } from './quick-timing';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const gamesTable = process.env.GAMES_TABLE!;
const bankTable = process.env.QUESTION_BANK_TABLE!;

function parseMessage(body: string): { roomCode: string; revision: number; deadline: number; roomTtl: number } {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid quick deadline message');
    throw error;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid quick deadline message');
  const message = value as Record<string, unknown>;
  if (typeof message.roomCode !== 'string' || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(message.roomCode) ||
      typeof message.revision !== 'number' || !Number.isSafeInteger(message.revision) || message.revision < 0 ||
      typeof message.deadline !== 'number' || !Number.isSafeInteger(message.deadline) || message.deadline < 0 ||
      typeof message.roomTtl !== 'number' || !Number.isSafeInteger(message.roomTtl) || message.roomTtl <= 0) {
    throw new Error('Invalid quick deadline message');
  }
  return { roomCode: message.roomCode, revision: message.revision, deadline: message.deadline, roomTtl: message.roomTtl };
}

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const failures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      const { roomCode, revision, deadline, roomTtl } = parseMessage(record.body);
      await processQuickDeadline(ddb, gamesTable, bankTable, roomCode, revision, deadline, QUICK_TIMING,
        Date.now, undefined, roomTtl);
    } catch (error) {
      console.error('Quick deadline processing failed', {
        messageId: record.messageId, error: error instanceof Error ? error.message : 'Unknown error',
      });
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
};
