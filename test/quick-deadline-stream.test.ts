import { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { SendMessageCommand } from '@aws-sdk/client-sqs';

const mockSend = jest.fn();
jest.mock('@aws-sdk/client-sqs', () => {
  const actual = jest.requireActual('@aws-sdk/client-sqs');
  return { ...actual, SQSClient: jest.fn().mockImplementation(() => ({ send: mockSend })) };
});

process.env.QUICK_DEADLINE_QUEUE_URL = 'queue-url';
import { deadlineMessage, handler } from '../lambda/game/quick-deadline-stream';

function record(): DynamoDBRecord {
  return {
    eventName: 'MODIFY',
    dynamodb: {
      OldImage: { quickRevision: { N: '2' } },
      NewImage: {
        PK: { S: 'ROOM#ABCD' }, SK: { S: 'META' }, mode: { S: 'quick' }, status: { S: 'active' },
        ttl: { N: '5000' }, quickRevision: { N: '3' },
        quickSession: { M: { revision: { N: '3' }, deadline: { N: '10501' } } },
      },
    },
  };
}

describe('durable deadline stream dispatch', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
    jest.spyOn(Date, 'now').mockReturnValue(10000);
  });
  afterEach(() => jest.restoreAllMocks());

  test('sends only an opaque deadline command with rounded-up delay', async () => {
    await handler({ Records: [record()] } as DynamoDBStreamEvent);
    const command = mockSend.mock.calls[0][0] as SendMessageCommand;
    expect(command.input).toEqual({
      QueueUrl: 'queue-url', DelaySeconds: 1,
      MessageBody: JSON.stringify({ roomCode: 'ABCD', revision: 3, deadline: 10501, roomTtl: 5000 }),
    });
  });

  test('ignores unrelated, unchanged and inactive deadlines', async () => {
    const unchanged = record();
    unchanged.dynamodb!.OldImage!.quickRevision = { N: '3' };
    const idle = record();
    idle.dynamodb!.NewImage!.quickSession.M!.deadline = { NULL: true };
    const hosted = record();
    hosted.dynamodb!.NewImage!.mode = { S: 'hosted' };
    await handler({ Records: [unchanged, idle, hosted, { eventName: 'REMOVE' }] } as DynamoDBStreamEvent);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('rejects invalid quick state and deadlines beyond the queue limit', async () => {
    const malformed = record();
    malformed.dynamodb!.NewImage!.quickSession.M!.revision = { N: '2' };
    expect(() => deadlineMessage(malformed)).toThrow('Invalid quick game stream record');
    const distant = record();
    distant.dynamodb!.NewImage!.quickSession.M!.deadline = { N: '911000' };
    await expect(handler({ Records: [distant] } as DynamoDBStreamEvent)).rejects.toThrow('queue delay limit');
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('propagates delivery failure so the stream retries', async () => {
    mockSend.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(handler({ Records: [record()] } as DynamoDBStreamEvent)).rejects.toThrow('queue unavailable');
  });
});
