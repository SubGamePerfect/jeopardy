import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { consumeQuickRateLimit } from '../lambda/game/quick-rate-limit';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick room rate limit', () => {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  beforeEach(() => mockSend.mockReset());

  test.each([['create', 10], ['join', 40]] as const)('atomically limits %s by source and minute', async (operation, limit) => {
    mockSend.mockResolvedValueOnce({});
    expect(await consumeQuickRateLimit(ddb, 'games', operation, '192.0.2.1', 120000)).toBe(true);
    const command = mockSend.mock.calls[0][0] as UpdateCommand;
    expect(command.input.ExpressionAttributeValues?.[':limit']).toBe(limit);
    expect(command.input.ExpressionAttributeValues?.[':ttl']).toBe(300);
    expect(command.input.ConditionExpression).toContain('#count < :limit');
    expect(JSON.stringify(command.input)).not.toContain('192.0.2.1');
  });

  test('returns false only for a conditional limit and propagates outages', async () => {
    mockSend.mockRejectedValueOnce(Object.assign(new Error('limited'), { name: 'ConditionalCheckFailedException' }))
      .mockRejectedValueOnce(new Error('unavailable'));
    await expect(consumeQuickRateLimit(ddb, 'games', 'create', 'ip', 0)).resolves.toBe(false);
    await expect(consumeQuickRateLimit(ddb, 'games', 'create', 'ip', 0)).rejects.toThrow('unavailable');
  });
});
