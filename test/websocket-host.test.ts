import { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { capabilityDigest, newRoomCapability } from '../lambda/game/room-capability';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

import { handler } from '../lambda/websocket/connect';

function event(token?: string): APIGatewayProxyWebsocketEventV2 & { queryStringParameters: Record<string, string> } {
  return {
    isBase64Encoded: false,
    queryStringParameters: { roomCode: 'ABCD', role: 'host', ...(token ? { hostCapability: token } : {}) },
    requestContext: {
      routeKey: '$connect', messageId: '', eventType: 'CONNECT', extendedRequestId: '', requestTime: '',
      messageDirection: 'IN', stage: 'prod', connectedAt: 0, requestTimeEpoch: 0, requestId: '',
      domainName: '', connectionId: 'conn1', apiId: '',
    },
  };
}

describe('host websocket connection authorization', () => {
  const token = newRoomCapability();
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { status: 'lobby', hostCapabilityHash: capabilityDigest(token) } };
      if (command instanceof PutCommand || command instanceof UpdateCommand) return {};
      throw new Error('Unexpected request');
    });
  });

  test('does not trust a self-declared host role', async () => {
    expect(await handler(event())).toMatchObject({ statusCode: 403 });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await handler(event(newRoomCapability()))).toMatchObject({ statusCode: 403 });
  });

  test('allows a capability-bearing host to connect', async () => {
    expect(await handler(event(token))).toMatchObject({ statusCode: 200 });
    expect(mockSend.mock.calls[1][0]).toBeInstanceOf(PutCommand);
    expect(mockSend.mock.calls[2][0]).toBeInstanceOf(UpdateCommand);
  });

  test.each(['host', 'player', 'tv'])('rejects legacy %s connections to quick rooms', async role => {
    mockSend.mockResolvedValueOnce({ Item: { mode: 'quick', status: 'lobby' } });
    const request = event(token);
    request.queryStringParameters.role = role;
    expect(await handler(request)).toMatchObject({ statusCode: 403 });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
