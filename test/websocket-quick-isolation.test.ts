import { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

import { handler as message } from '../lambda/websocket/message';
import { handler as disconnect } from '../lambda/websocket/disconnect';

const event: APIGatewayProxyWebsocketEventV2 = {
  isBase64Encoded: false,
  body: JSON.stringify({ action: 'BUZZ_IN', payload: {} }),
  requestContext: {
    routeKey: '$default', messageId: '', eventType: 'MESSAGE', extendedRequestId: '', requestTime: '',
    messageDirection: 'IN', stage: 'prod', connectedAt: 0, requestTimeEpoch: 0, requestId: '',
    domainName: 'example.com', connectionId: 'conn1', apiId: '',
  },
};

describe('hosted socket isolation', () => {
  beforeEach(() => mockSend.mockReset());

  test.each([message, disconnect])('rejects a quick connection record without mutating state', async handler => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: 'QUICK_CONN#conn1', roomCode: 'ABCD', connId: 'conn1' }] });
    expect(await handler(event)).toMatchObject({ statusCode: 403 });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test.each([message, disconnect])('rejects a legacy connection in a quick room without mutating state', async handler => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: 'CONN#conn1', roomCode: 'ABCD', connId: 'conn1', role: 'player' }] })
      .mockResolvedValueOnce({ Item: { mode: 'quick', status: 'active' } });
    expect(await handler(event)).toMatchObject({ statusCode: 403 });
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});
