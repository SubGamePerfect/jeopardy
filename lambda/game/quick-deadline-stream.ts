import { DynamoDBStreamEvent, DynamoDBRecord } from 'aws-lambda';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

const sqs = new SQSClient({});
const queueUrl = process.env.QUICK_DEADLINE_QUEUE_URL!;

export function deadlineMessage(record: DynamoDBRecord): { roomCode: string; revision: number; deadline: number; roomTtl: number } | null {
  const image = record.dynamodb?.NewImage;
  if (!image || image.SK?.S !== 'META' || image.mode?.S !== 'quick' || image.status?.S !== 'active') return null;
  const pk = image.PK?.S;
  const revision = Number(image.quickRevision?.N);
  const deadlineField = image.quickSession?.M?.deadline;
  const sessionRevision = Number(image.quickSession?.M?.revision?.N);
  const roomTtl = Number(image.ttl?.N);
  if (!pk || !/^ROOM#[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(pk) ||
      !image.quickRevision?.N || !Number.isSafeInteger(revision) || revision < 0 ||
      !image.quickSession?.M?.revision?.N || sessionRevision !== revision ||
      !image.ttl?.N || !Number.isSafeInteger(roomTtl) || roomTtl <= 0 || !deadlineField) {
    throw new Error('Invalid quick game stream record');
  }
  if (deadlineField.NULL === true) return null;
  const deadline = Number(deadlineField.N);
  if (!deadlineField.N || !Number.isSafeInteger(deadline) || deadline < 0) {
    throw new Error('Invalid quick game deadline');
  }
  if (record.dynamodb?.OldImage?.quickRevision?.N === image.quickRevision.N) return null;
  return { roomCode: pk.slice(5), revision, deadline, roomTtl };
}

export const handler = async (event: DynamoDBStreamEvent): Promise<void> => {
  if (!queueUrl) throw new Error('Quick deadline queue is not configured');
  for (const record of event.Records) {
    const message = deadlineMessage(record);
    if (!message) continue;
    const delay = Math.max(0, Math.ceil((message.deadline - Date.now()) / 1000));
    if (delay > 900) throw new Error('Quick game deadline exceeds queue delay limit');
    await sqs.send(new SendMessageCommand({
      QueueUrl: queueUrl, MessageBody: JSON.stringify(message), DelaySeconds: delay,
    }));
  }
};
