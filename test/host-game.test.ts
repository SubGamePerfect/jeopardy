import { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { verifyRoomCapability } from '../lambda/game/room-capability';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

import { handler } from '../lambda/game/hostGame';

const event: APIGatewayProxyEventV2WithJWTAuthorizer = {
  version: '2.0', routeKey: '', rawPath: '', rawQueryString: '', headers: {}, isBase64Encoded: false,
  pathParameters: { setId: 's1' },
  requestContext: {
    accountId: '', apiId: '', domainName: '', domainPrefix: '',
    http: { method: 'POST', path: '', protocol: '', sourceIp: '', userAgent: '' },
    requestId: '', routeKey: '', stage: '', time: '', timeEpoch: 0,
    authorizer: { principalId: '', integrationLatency: 0, jwt: { claims: { sub: 'u1' }, scopes: [] } },
  },
};

describe('host room creation', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 's1' } };
      if (command instanceof QueryCommand) return {
        Items: [{ category: { name: 'History', slug: 'history', questions: [100, 200, 300, 400, 500]
          .map(value => ({ value, clue: 'A clue', answer: 'An answer' })) } }],
      };
      if (command instanceof PutCommand) return {};
      throw new Error('Unexpected request');
    });
  });

  test('atomically reserves a code and returns a capability whose digest is stored', async () => {
    const result = await handler(event);
    if (typeof result === 'string') throw new Error('Expected structured result');
    expect(result.statusCode).toBe(200);
    const { roomCode, hostCapability } = JSON.parse(String(result.body));
    const put = mockSend.mock.calls.find(([command]) => command instanceof PutCommand)?.[0];
    expect(put.input.ConditionExpression).toBe('attribute_not_exists(PK)');
    expect(put.input.Item.roomCode).toBe(roomCode);
    expect(verifyRoomCapability(hostCapability, put.input.Item.hostCapabilityHash)).toBe(true);
    expect(JSON.stringify(put.input.Item)).not.toContain(hostCapability);
  });

  test('retries a room code collision instead of overwriting another room', async () => {
    let attempts = 0;
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 's1' } };
      if (command instanceof QueryCommand) return {
        Items: [{ category: { name: 'History', questions: [100, 200, 300, 400, 500]
          .map(value => ({ value, clue: 'Clue', answer: 'Answer' })) } }],
      };
      if (command instanceof PutCommand && attempts++ === 0) {
        const error = new Error('collision');
        error.name = 'ConditionalCheckFailedException';
        throw error;
      }
      if (command instanceof PutCommand) return {};
      throw new Error('Unexpected request');
    });
    expect(await handler(event)).toMatchObject({ statusCode: 200 });
    expect(attempts).toBe(2);
  });
});
