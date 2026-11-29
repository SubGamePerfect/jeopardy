import { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';

const mockSend = jest.fn();
jest.mock('../lambda/shared/db', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, ddb: { send: mockSend } };
});

import { handler } from '../lambda/sets/handler';

function event(method: string, rawPath: string): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    version: '2.0', routeKey: '', rawPath, rawQueryString: '', headers: {}, isBase64Encoded: false,
    body: JSON.stringify({ name: 'History', slug: 'history', questions: [] }),
    requestContext: {
      accountId: '', apiId: '', domainName: '', domainPrefix: '',
      http: { method, path: rawPath, protocol: '', sourceIp: '', userAgent: '' },
      requestId: '', routeKey: '', stage: '', time: '', timeEpoch: 0,
      authorizer: { principalId: '', integrationLatency: 0, jwt: { claims: { sub: 'user-1' }, scopes: [] } },
    },
  };
}

describe('saved category ownership', () => {
  beforeEach(() => jest.clearAllMocks());

  test.each([
    ['POST', '/sets/s1/categories'],
    ['PUT', '/sets/s1/categories/history'],
    ['DELETE', '/sets/s1/categories/history'],
    ['DELETE', '/sets/s1'],
  ])('denies %s %s when the set is not owned', async (method, path) => {
    mockSend.mockResolvedValueOnce({});
    expect(await handler(event(method, path))).toMatchObject({ statusCode: 404 });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
  });

  test.each([
    ['POST', '/sets/s1/categories'],
    ['PUT', '/sets/s1/categories/history'],
    ['DELETE', '/sets/s1/categories/history'],
  ])('conditionally checks ownership during %s %s', async (method, path) => {
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } });
    if (method === 'PUT') mockSend.mockResolvedValueOnce({ Item: { category: { name: 'History', slug: 'history', questions: [] } } });
    mockSend.mockResolvedValueOnce({});
    expect(await handler(event(method, path))).toMatchObject({ statusCode: method === 'POST' ? 201 : 200 });
    const transaction = mockSend.mock.calls[method === 'PUT' ? 2 : 1][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems[0].Update).toMatchObject({
      Key: { PK: 'USER#user-1', SK: 'SET#s1' }, ConditionExpression: 'attribute_exists(PK)',
      UpdateExpression: 'SET categoryRevision = if_not_exists(categoryRevision, :zero) + :one',
    });
  });

  test('uses the editor snapshot as a precondition without storing it in the category', async () => {
    const request = event('PUT', '/sets/s1/categories/history');
    const original = { name: 'History', slug: 'history', questions: [] };
    const updated = { ...original, questions: [{ value: 100, clue: 'A clue', answer: 'An answer' }] };
    request.body = JSON.stringify({ ...updated, expectedCategory: original });
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } }).mockResolvedValueOnce({ Item: { category: original } }).mockResolvedValueOnce({});
    expect(await handler(request)).toMatchObject({ statusCode: 200 });
    expect(mockSend.mock.calls[2][0].input.TransactItems[1].Put).toMatchObject({
      Item: { category: updated },
      ConditionExpression: 'category = :original',
      ExpressionAttributeValues: { ':original': original },
    });
  });

  test('does not replace a generated category when adding a duplicate slug', async () => {
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } }).mockResolvedValueOnce({});
    expect(await handler(event('POST', '/sets/s1/categories'))).toMatchObject({ statusCode: 201 });
    expect(mockSend.mock.calls[1][0].input.TransactItems[1].Put.ConditionExpression).toBe('attribute_not_exists(PK)');
    const conflict = new Error('conflict');
    conflict.name = 'TransactionCanceledException';
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } }).mockRejectedValueOnce(conflict);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await handler(event('POST', '/sets/s1/categories'))).toMatchObject({ statusCode: 409 });
    warn.mockRestore();
  });

  test('preserves trusted attribution only for unchanged content and rejects client-supplied attribution', async () => {
    const origin = { bankVersion: 'v1', questionId: 'id', revision: 'rev', aliases: ['alias'] };
    const original = { name: 'History', slug: 'history', questions: [
      { value: 100, clue: 'A clue', answer: 'An answer', bankOrigin: origin },
      { value: 200, clue: 'Old clue', answer: 'Old answer', bankOrigin: origin },
    ] };
    const request = event('PUT', '/sets/s1/categories/history');
    request.body = JSON.stringify({ ...original, questions: [
      { value: 100, clue: 'A clue', answer: 'An answer', bankOrigin: { ...origin, aliases: ['forged'] } },
      { value: 200, clue: 'Changed clue', answer: 'Old answer', bankOrigin: origin },
      { value: 300, clue: 'New', answer: 'New', bankOrigin: origin },
    ], expectedCategory: original });
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } })
      .mockResolvedValueOnce({ Item: { category: original } }).mockResolvedValueOnce({});
    const result = await handler(request);
    expect(result).toMatchObject({ statusCode: 200 });
    if (typeof result === 'string') throw new Error('Expected HTTP response');
    const saved = JSON.parse(String(result.body));
    expect(saved.questions[0].bankOrigin).toEqual(origin);
    expect(saved.questions[1].bankOrigin).toBeUndefined();
    expect(saved.questions[2].bankOrigin).toBeUndefined();
    expect(mockSend.mock.calls[2][0].input.TransactItems[1].Put.ExpressionAttributeValues[':original']).toEqual(original);
  });

  test('does not trust attribution supplied on category creation', async () => {
    const request = event('POST', '/sets/s1/categories');
    request.body = JSON.stringify({ name: 'History', slug: 'history', questions: [
      { value: 100, clue: 'A', answer: 'B', bankOrigin: { questionId: 'forged' } },
    ] });
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } }).mockResolvedValueOnce({});
    const result = await handler(request);
    if (typeof result === 'string') throw new Error('Expected HTTP response');
    expect(JSON.parse(String(result.body)).questions[0]).not.toHaveProperty('bankOrigin');
  });

  test.each([
    ['answer', { value: 100, clue: 'A clue', answer: 'Changed answer' }],
    ['value', { value: 200, clue: 'A clue', answer: 'An answer' }],
  ])('clears attribution when the %s changes', async (_field, changed) => {
    const origin = { bankVersion: 'v1', questionId: 'id', revision: 'rev', aliases: ['alias'] };
    const original = {
      name: 'History', slug: 'history',
      questions: [{ value: 100, clue: 'A clue', answer: 'An answer', bankOrigin: origin }],
    };
    const request = event('PUT', '/sets/s1/categories/history');
    request.body = JSON.stringify({ ...original, questions: [{ ...changed, bankOrigin: origin }] });
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } })
      .mockResolvedValueOnce({ Item: { category: original } }).mockResolvedValueOnce({});
    const result = await handler(request);
    if (typeof result === 'string') throw new Error('Expected HTTP response');
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(String(result.body)).questions[0]).not.toHaveProperty('bankOrigin');
  });

  test('rejects stale editor snapshots before writing and conditions unsnapshotted edits', async () => {
    const stored = { name: 'History', slug: 'history', questions: [{ value: 100, clue: 'New', answer: 'Answer' }] };
    const request = event('PUT', '/sets/s1/categories/history');
    request.body = JSON.stringify({ ...stored, expectedCategory: { ...stored, questions: [] } });
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } }).mockResolvedValueOnce({ Item: { category: stored } });
    expect(await handler(request)).toMatchObject({ statusCode: 409 });
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    mockSend.mockClear();
    request.body = JSON.stringify(stored);
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } })
      .mockResolvedValueOnce({ Item: { category: stored } }).mockResolvedValueOnce({});
    expect(await handler(request)).toMatchObject({ statusCode: 200 });
    expect(mockSend.mock.calls[2][0].input.TransactItems[1].Put).toMatchObject({
      ConditionExpression: 'category = :original',
      ExpressionAttributeValues: { ':original': stored },
    });
  });

  test('reports an editor conflict without losing the user input', async () => {
    const request = event('PUT', '/sets/s1/categories/history');
    const original = { name: 'History', slug: 'history', questions: [] };
    request.body = JSON.stringify({ ...original, expectedCategory: original });
    const conflict = new Error('conflict');
    conflict.name = 'TransactionCanceledException';
    mockSend.mockResolvedValueOnce({ Item: { setId: 's1' } }).mockResolvedValueOnce({ Item: { category: original } }).mockRejectedValueOnce(conflict);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await handler(request)).toMatchObject({ statusCode: 409 });
    warn.mockRestore();
  });
});
