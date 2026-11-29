import { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';

const dbSend = jest.fn();
const apiSend = jest.fn();
const connectQuick = jest.fn();
const disconnectQuick = jest.fn();
const lookupQuick = jest.fn();
const handleMessage = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: dbSend }) } };
});
jest.mock('@aws-sdk/client-apigatewaymanagementapi', () => {
  const actual = jest.requireActual('@aws-sdk/client-apigatewaymanagementapi');
  return { ...actual, ApiGatewayManagementApiClient: jest.fn().mockImplementation(() => ({ send: apiSend })) };
});
jest.mock('../lambda/game/quick-transport-connections', () => ({
  connectQuickTransport: connectQuick, disconnectQuickTransport: disconnectQuick,
}));
jest.mock('../lambda/game/quick-connections', () => ({ lookupQuickConnection: lookupQuick }));
jest.mock('../lambda/game/quick-transport-message', () => ({ handleQuickTransportMessage: handleMessage }));
import { handler as connect } from '../lambda/websocket/connect';
import { handler as disconnect } from '../lambda/websocket/disconnect';
import { handler as message } from '../lambda/websocket/message';
import { BankUnavailableError } from '../lambda/question-bank/store';
import { BoardShortageError } from '../lambda/question-bank/generate';

const event: APIGatewayProxyWebsocketEventV2 & { queryStringParameters: Record<string, string> } = {
  isBase64Encoded: false, body: '{"action":"QUICK_SYNC","afterSequence":0}',
  queryStringParameters: { role: 'quick-player', roomCode: 'ABCD', capability: 'cap' },
  requestContext: {
    routeKey: '$connect', messageId: '', eventType: 'CONNECT', extendedRequestId: '', requestTime: '',
    messageDirection: 'IN', stage: 'prod', connectedAt: 0, requestTimeEpoch: 0, requestId: '',
    domainName: 'example.com', connectionId: 'conn', apiId: '',
  },
};

describe('feature-gated quick websocket adapter', () => {
  const previous = process.env.QUICK_GAME_ENABLED;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.QUICK_GAME_ENABLED = 'true';
    process.env.QUESTION_BANK_TABLE = 'bank';
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.QUICK_GAME_ENABLED;
    else process.env.QUICK_GAME_ENABLED = previous;
  });

  test('does not expose quick connections without the feature gate', async () => {
    process.env.QUICK_GAME_ENABLED = 'false';
    expect(await connect(event)).toMatchObject({ statusCode: 403 });
    expect(connectQuick).not.toHaveBeenCalled();
  });

  test('dispatches connection and disconnection without exposing capabilities', async () => {
    expect(await connect(event)).toMatchObject({ statusCode: 200 });
    expect(connectQuick.mock.calls[0].slice(3, 7)).toEqual(['ABCD', 'player', 'cap', 'conn']);
    disconnectQuick.mockResolvedValueOnce(true);
    expect(await disconnect(event)).toMatchObject({ statusCode: 200 });
    expect(dbSend).not.toHaveBeenCalled();
  });

  test('sends public transport responses to the originating connection', async () => {
    lookupQuick.mockResolvedValueOnce({ role: 'player', roomCode: 'ABCD', ttl: 5000 });
    handleMessage.mockResolvedValueOnce({ action: 'QUICK_STATE', payload: { phase: 'choosing' } });
    apiSend.mockResolvedValueOnce({});
    expect(await message(event)).toMatchObject({ statusCode: 200 });
    const sent = JSON.parse(Buffer.from(apiSend.mock.calls[0][0].input.Data).toString('utf8'));
    expect(sent).toEqual({ action: 'QUICK_STATE', payload: { phase: 'choosing' } });
  });

  test('reports failed actions without echoing private request data', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    lookupQuick.mockResolvedValueOnce({ role: 'player', roomCode: 'ABCD', ttl: 5000 });
    handleMessage.mockRejectedValueOnce(new Error('Invalid quick game action'));
    apiSend.mockResolvedValueOnce({});
    expect(await message(event)).toMatchObject({ statusCode: 500 });
    const sent = JSON.parse(Buffer.from(apiSend.mock.calls[0][0].input.Data).toString('utf8'));
    expect(sent.action).toBe('QUICK_ERROR');
    expect(JSON.stringify(sent)).not.toContain('cap');
    log.mockRestore();
  });

  test.each([
    [new BankUnavailableError('private detail'), 'The question bank is not available yet.'],
    [new BoardShortageError('private detail'), 'Could not find enough suitable questions for a complete board. Try again.'],
    [Object.assign(new Error('private detail'), { name: 'TransactionCanceledException' }),
      'The game changed while processing your action. Sync and retry.'],
  ])('reports actionable safe errors', async (failure, expected) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    lookupQuick.mockResolvedValueOnce({ role: 'display', roomCode: 'ABCD', ttl: 5000 });
    handleMessage.mockRejectedValueOnce(failure);
    apiSend.mockResolvedValueOnce({});
    await message(event);
    const sent = JSON.parse(Buffer.from(apiSend.mock.calls[0][0].input.Data).toString('utf8'));
    expect(sent.payload.message).toBe(expected);
    expect(JSON.stringify(sent)).not.toContain('private detail');
    log.mockRestore();
  });
});
