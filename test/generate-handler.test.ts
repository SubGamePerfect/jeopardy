import { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { BankUnavailableError } from '../lambda/question-bank/store';

const mockSend = jest.fn();
const mockCategories = jest.fn();
const mockCandidates = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

jest.mock('../lambda/question-bank/store', () => {
  const actual = jest.requireActual('../lambda/question-bank/store');
  return {
    ...actual,
    QuestionBank: jest.fn().mockImplementation(() => ({ categories: mockCategories, candidates: mockCandidates })),
  };
});

import { handler } from '../lambda/sets/generate';

function event(slug?: string): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    version: '2.0', routeKey: '', rawPath: '', rawQueryString: '', headers: {}, isBase64Encoded: false,
    pathParameters: { setId: 'set-1', ...(slug ? { slug } : {}) },
    requestContext: {
      accountId: '', apiId: '', domainName: '', domainPrefix: '',
      http: { method: 'POST', path: '', protocol: '', sourceIp: '', userAgent: '' },
      requestId: '', routeKey: '', stage: '', time: '', timeEpoch: 0,
      authorizer: { principalId: '', integrationLatency: 0, jwt: { claims: { sub: 'user-1' }, scopes: [] } },
    },
  };
}

describe('saved-set generation handler', () => {
  const original = {
    name: 'History', slug: 'history',
    questions: [{ value: 100, clue: 'Existing clue', answer: 'Existing answer' }],
  };
  function fullBoardFixture() {
    mockCategories.mockResolvedValue(Array.from({ length: 5 }, (_, i) =>
      ({ id: `v1#c${i}`, name: `Category ${i}`, slug: `c${i}` })));
    mockCandidates.mockImplementation(async (category: { id: string }) =>
      [100, 200, 300, 400, 500].map(value => ({
        categoryId: category.id, value,
        question: createQuestionRecord({
          source: { dataset: 'quasar-t', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
          clue: `Synthetic clue ${category.id} ${value}`, answer: `Synthetic answer ${category.id} ${value}`,
          aliases: [`Alternative ${category.id} ${value}`],
        }),
      })));
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1', categoryRevision: 7 } };
      if (command instanceof QueryCommand) return { Items: [] };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected command');
    });
    const request = event();
    request.rawPath = '/sets/set-1/generate-board';
    return request;
  }
  beforeEach(() => {
    jest.clearAllMocks();
    mockCategories.mockResolvedValue([{ id: 'v1#history', name: 'History', slug: 'history' }]);
    mockCandidates.mockResolvedValue([200, 300, 400, 500].map(value => ({
      categoryId: 'v1#history', value,
      question: createQuestionRecord({
        source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: String(value) },
        clue: `Synthetic clue ${value}`, answer: `Synthetic answer ${value}`,
      }),
    })));
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1' } };
      if (command instanceof QueryCommand) return { Items: [{ category: original }] };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected command');
    });
  });

  test('checks ownership before reading bank', async () => {
    mockSend.mockResolvedValueOnce({});
    const result = await handler(event('history'));
    expect(result).toMatchObject({ statusCode: 404 });
    expect(mockCategories).not.toHaveBeenCalled();
  });

  test('saves generated questions conditionally with usage history and clearance gate', async () => {
    const result = await handler(event('history'));
    expect(result).toMatchObject({ statusCode: 200 });
    if (typeof result === 'string') throw new Error('Expected structured response');
    const payload = JSON.parse(String(result.body));
    expect(payload.category.questions).toHaveLength(5);
    expect(payload.category.questions[0]).toEqual(original.questions[0]);
    const generated = payload.category.questions[1];
    expect(generated.bankOrigin).toMatchObject({
      bankVersion: 'v1', questionId: expect.stringMatching(/^[a-f0-9]{64}$/),
      revision: expect.stringMatching(/^[a-f0-9]{64}$/), aliases: [],
    });
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems).toHaveLength(11);
    expect(transaction.input.TransactItems[0].Update).toMatchObject({
      ExpressionAttributeValues: { ':revision': 0, ':next': 1 },
      ConditionExpression: expect.stringContaining('categoryRevision = :revision'),
    });
    expect(transaction.input.TransactItems[1].ConditionCheck.ConditionExpression).toContain('clearedSources');
    expect(transaction.input.TransactItems[2].Put).toMatchObject({
      Item: { category: payload.category },
      ConditionExpression: 'category = :original',
      ExpressionAttributeValues: { ':original': original },
    });
  });

  test('surfaces a disabled bank and a question shortage without changing the set', async () => {
    mockCategories.mockRejectedValueOnce(new BankUnavailableError());
    expect(await handler(event('history'))).toMatchObject({ statusCode: 503 });
    mockCandidates.mockResolvedValueOnce([]);
    expect(await handler(event('history'))).toMatchObject({ statusCode: 422 });
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('does not fill a category from a completely unrelated bank category', async () => {
    mockCategories.mockResolvedValueOnce([{ id: 'v1#science', name: 'Science', slug: 'science' }]);
    const result = await handler(event('history'));
    expect(result).toMatchObject({ statusCode: 422 });
    expect(mockCandidates).not.toHaveBeenCalled();
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('does not fill when only a common word matches the bank category', async () => {
    mockCategories.mockResolvedValueOnce([{ id: 'v1#stocks', name: 'The stock exchange', slug: 'stocks' }]);
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1' } };
      if (command instanceof QueryCommand) return { Items: [{ category: { ...original, name: 'The history of dogs' } }] };
      throw new Error('Unexpected command');
    });
    expect(await handler(event('history'))).toMatchObject({ statusCode: 422 });
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  test('rejects a weak partial category match before reading candidates', async () => {
    mockCategories.mockResolvedValueOnce([{ id: 'v1#world-history', name: 'World History', slug: 'world-history' }]);
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1' } };
      if (command instanceof QueryCommand) return { Items: [{ category: { ...original, name: 'History of Dogs' } }] };
      throw new Error('Unexpected command');
    });
    expect(await handler(event('history'))).toMatchObject({ statusCode: 422 });
    expect(mockCandidates).not.toHaveBeenCalled();
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('combines same-name category instances and prefers unseen questions', async () => {
    mockCategories.mockResolvedValueOnce([
      { id: 'v1#history', name: 'History', slug: 'history' },
      { id: 'v1#history2', name: ' HISTORY ', slug: 'history2' },
    ]);
    mockCandidates.mockImplementation(async (category: { id: string }) =>
      [200, 300, 400, 500].map(value => ({
        categoryId: category.id, value,
        ...(category.id === 'v1#history' ? { participantLastUsedAt: 123 } : {}),
        question: createQuestionRecord({
          source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
          clue: `${category.id} clue ${value}`, answer: `${category.id} answer ${value}`,
        }),
      })));
    const result = await handler(event('history'));
    expect(result).toMatchObject({ statusCode: 200 });
    if (typeof result === 'string') throw new Error('Expected structured response');
    const payload = JSON.parse(String(result.body));
    expect(payload.repeatedParticipantHistory).toBe(false);
    expect(payload.category.questions.slice(1).every((item: { clue: string }) => item.clue.startsWith('v1#history2'))).toBe(true);
    expect(mockCandidates).toHaveBeenCalledTimes(2);
  });

  test('limits matching category reads and reports failures without saving', async () => {
    mockCategories.mockResolvedValueOnce(Array.from({ length: 12 }, (_, index) =>
      ({ id: `v1#history${index}`, name: 'History', slug: `history${index}` })));
    let active = 0;
    let maxActive = 0;
    mockCandidates.mockImplementation(async (category: { id: string }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return [200, 300, 400, 500].map(value => ({
        categoryId: category.id, value,
        question: createQuestionRecord({
          source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
          clue: `${category.id} clue ${value}`, answer: `${category.id} answer ${value}`,
        }),
      }));
    });
    expect(await handler(event('history'))).toMatchObject({ statusCode: 200 });
    expect(mockCandidates).toHaveBeenCalledTimes(8);
    expect(maxActive).toBe(4);
    mockSend.mockClear();
    mockCandidates.mockRejectedValue(new Error('database failed'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await handler(event('history'))).toMatchObject({ statusCode: 500 });
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    log.mockRestore();
  });

  test('reports concurrent category changes rather than overwriting them', async () => {
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1' } };
      if (command instanceof QueryCommand) return { Items: [{ category: original }] };
      if (command instanceof TransactWriteCommand) {
        const error = new Error('conflict');
        error.name = 'TransactionCanceledException';
        throw error;
      }
      throw new Error('Unexpected command');
    });

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await handler(event('history'))).toMatchObject({ statusCode: 409 });
    warn.mockRestore();
  });

  test('conditions generation on the entire set snapshot revision', async () => {
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1', categoryRevision: 7 } };
      if (command instanceof QueryCommand) return { Items: [{ category: original }] };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected command');
    });
    expect(await handler(event('history'))).toMatchObject({ statusCode: 200 });
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems[0].Update).toMatchObject({
      ConditionExpression: 'attribute_exists(PK) AND categoryRevision = :revision',
      ExpressionAttributeValues: { ':revision': 7, ':next': 8 },
    });
  });

  test('creates an entire new category without overwriting an existing category', async () => {
    mockCategories.mockResolvedValueOnce([{ id: 'v1#science', name: 'Science', slug: 'science' }]);
    mockCandidates.mockResolvedValueOnce([100, 200, 300, 400, 500].map(value => ({
      categoryId: 'v1#science', value,
      question: createQuestionRecord({
        source: { dataset: 'quasar-t', datasetVersion: 'fixture', recordId: String(value) },
        clue: `Science clue ${value}`, answer: `Science answer ${value}`,
      }),
    })));
    const result = await handler(event());
    expect(result).toMatchObject({ statusCode: 200 });
    if (typeof result === 'string') throw new Error('Expected structured response');
    const category = JSON.parse(String(result.body)).category;
    expect(category.questions).toHaveLength(5);
    for (const question of category.questions) {
      expect(question.bankOrigin).toMatchObject({
        bankVersion: 'v1', questionId: expect.stringMatching(/^[a-f0-9]{64}$/),
        revision: expect.stringMatching(/^[a-f0-9]{64}$/), aliases: [],
      });
    }
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems[2].Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(PK)',
      Item: { PK: 'SET#set-1', SK: 'CATEGORY#science', category },
    });
  });

  test('atomically creates a five-category editable board in an empty set', async () => {
    const result = await handler(fullBoardFixture());
    if (typeof result === 'string') throw new Error('Expected structured response');
    expect(result.statusCode).toBe(200);
    const payload = JSON.parse(String(result.body));
    expect(payload.categories).toHaveLength(5);
    expect(payload.categories.flatMap((category: { questions: unknown[] }) => category.questions)).toHaveLength(25);
    expect(payload.categories.every((category: { questions: { bankOrigin: { bankVersion: string } }[] }) =>
      category.questions.every(question => question.bankOrigin.bankVersion === 'v1'))).toBe(true);
    const origins = payload.categories.flatMap((category: { questions: { bankOrigin: { questionId: string; revision: string; aliases: string[] } }[] }) =>
      category.questions.map(question => question.bankOrigin));
    expect(new Set(origins.map((origin: { questionId: string }) => origin.questionId)).size).toBe(25);
    expect(origins.every((origin: { revision: string; aliases: string[] }) =>
      /^[a-f0-9]{64}$/.test(origin.revision) && origin.aliases.length === 1)).toBe(true);
    const writes = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0].input.TransactItems;
    expect(writes).toHaveLength(57);
    expect(writes[0].Update).toMatchObject({
      ConditionExpression: 'attribute_exists(PK) AND categoryRevision = :revision',
      ExpressionAttributeValues: { ':revision': 7, ':next': 8 },
    });
    expect(writes[1].ConditionCheck.ExpressionAttributeValues[':version']).toBe('v1');
    expect(writes.slice(2, 7).map((item: { Put: { Item: { category: unknown }; ConditionExpression: string } }) => item.Put.Item.category))
      .toEqual(payload.categories);
    expect(writes.slice(2, 7).every((item: { Put: { ConditionExpression: string } }) =>
      item.Put.ConditionExpression === 'attribute_not_exists(PK)')).toBe(true);
    expect(writes.slice(7).every((item: { Update: { ConditionExpression: string } }) =>
      item.Update.ConditionExpression.includes('lastUsedAt'))).toBe(true);
  });

  test('refuses full-board generation for a nonempty set without reading the bank', async () => {
    const request = event();
    request.rawPath = '/sets/set-1/generate-board';
    expect(await handler(request)).toMatchObject({ statusCode: 409 });
    expect(mockCategories).not.toHaveBeenCalled();
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('returns a shortage without partially saving a full board', async () => {
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1' } };
      if (command instanceof QueryCommand) return { Items: [] };
      throw new Error('Unexpected command');
    });
    const request = event();
    request.rawPath = '/sets/set-1/generate-board';
    expect(await handler(request)).toMatchObject({ statusCode: 422 });
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('rejects a stale full-board transaction', async () => {
    const request = fullBoardFixture();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { categoryRevision: 7 } };
      if (command instanceof QueryCommand) return { Items: [] };
      if (command instanceof TransactWriteCommand) {
        const error = new Error('conflict');
        error.name = 'TransactionCanceledException';
        throw error;
      }
      throw new Error('Unexpected command');
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await handler(request)).toMatchObject({ statusCode: 409 });
    } finally {
      warn.mockRestore();
    }
  });

  test('returns unavailable without writing a full board', async () => {
    const request = fullBoardFixture();
    mockCategories.mockRejectedValue(new BankUnavailableError());
    expect(await handler(request)).toMatchObject({ statusCode: 503 });
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('rejects full-board candidates from a different category', async () => {
    const request = fullBoardFixture();
    mockCandidates.mockResolvedValue([{ categoryId: 'v1#wrong' }]);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await handler(request)).toMatchObject({ statusCode: 500 });
      expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  test('prefers an unseen new category across the sampled candidates', async () => {
    mockCategories.mockResolvedValueOnce([
      { id: 'v1#seen', name: 'Seen', slug: 'seen' },
      { id: 'v1#fresh', name: 'Fresh', slug: 'fresh' },
    ]);
    mockCandidates.mockImplementation(async (category: { id: string }) =>
      [100, 200, 300, 400, 500].map(value => ({
        categoryId: category.id, value,
        ...(category.id === 'v1#seen' ? { participantLastUsedAt: 123 } : {}),
        question: createQuestionRecord({
          source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
          clue: `${category.id} clue ${value}`, answer: `${category.id} answer ${value}`,
        }),
      })));
    const result = await handler(event());
    if (typeof result === 'string') throw new Error('Expected structured response');
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(String(result.body))).toMatchObject({
      category: { slug: 'fresh' }, repeatedParticipantHistory: false,
    });
    expect(mockCandidates).toHaveBeenCalledTimes(2);
  });

  test('minimizes repeats among probed categories when no unseen category exists', async () => {
    mockCategories.mockResolvedValueOnce([
      { id: 'v1#more', name: 'More', slug: 'more' },
      { id: 'v1#less', name: 'Less', slug: 'less' },
    ]);
    mockCandidates.mockImplementation(async (category: { id: string }) =>
      [100, 200, 300, 400, 500].map(value => ({
        categoryId: category.id, value,
        ...(category.id === 'v1#more' || value === 100 ? { participantLastUsedAt: 123 } : {}),
        question: createQuestionRecord({
          source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: `${category.id}-${value}` },
          clue: `${category.id} clue ${value}`, answer: `${category.id} answer ${value}`,
        }),
      })));
    const result = await handler(event());
    if (typeof result === 'string') throw new Error('Expected structured response');
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(String(result.body))).toMatchObject({
      category: { slug: 'less' }, repeatedParticipantHistory: true,
    });
  });

  test('bounds new-category probes and propagates read errors without saving', async () => {
    mockCategories.mockResolvedValue(Array.from({ length: 25 }, (_, index) =>
      ({ id: `v1#c${index}`, name: `Category ${index}`, slug: `c${index}` })));
    let active = 0;
    let maxActive = 0;
    mockCandidates.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return [];
    });
    expect(await handler(event())).toMatchObject({ statusCode: 422 });
    expect(mockCandidates).toHaveBeenCalledTimes(20);
    expect(maxActive).toBe(4);
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    mockCandidates.mockRejectedValue(new Error('database failed'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await handler(event())).toMatchObject({ statusCode: 500 });
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    log.mockRestore();
  });

  test('does not create a duplicate displayed category with a different bank slug', async () => {
    mockCategories.mockResolvedValueOnce([{ id: 'v1#other', name: ' ＨＩＳＴＯＲＹ ', slug: 'other' }]);
    expect(await handler(event())).toMatchObject({ statusCode: 422 });
    expect(mockCandidates).not.toHaveBeenCalled();
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('does not mask unexpected failures as success', async () => {
    mockCandidates.mockRejectedValueOnce(new Error('Database failed'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await handler(event('history'))).toMatchObject({ statusCode: 500 });
    log.mockRestore();
  });
});
