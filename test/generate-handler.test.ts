import { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { Candidate, QuestionValue } from '../lambda/question-bank/selection';
import { BankUnavailableError } from '../lambda/question-bank/store';
import { Wikipedia } from '../lambda/question-bank/wikipedia';
import { createGenerateHandler, GenerateDeps } from '../lambda/sets/generate';

function candidate(id: string, value: QuestionValue, categoryId = 'v1#seed:x'): Candidate {
  return {
    categoryId, value,
    question: createQuestionRecord({
      source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${id}-${value}` },
      clue: `Synthetic clue ${id} ${value}`, answer: `Synthetic answer ${id} ${value}`, aliases: [`Alias ${id} ${value}`],
    }),
  };
}

function event(options: { slug?: string; path?: string; body?: unknown } = {}): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    version: '2.0', routeKey: '', rawPath: options.path ?? '/sets/set-1/categories/generate', rawQueryString: '', headers: {},
    isBase64Encoded: false, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    pathParameters: { setId: 'set-1', ...(options.slug ? { slug: options.slug } : {}) },
    requestContext: {
      accountId: '', apiId: '', domainName: '', domainPrefix: '',
      http: { method: 'POST', path: '', protocol: '', sourceIp: '', userAgent: '' },
      requestId: '', routeKey: '', stage: '', time: '', timeEpoch: 0,
      authorizer: { principalId: '', integrationLatency: 0, jwt: { claims: { sub: 'user-1' }, scopes: [] } },
    },
  };
}

const partial = {
  name: 'Space exploration', slug: 'space-exploration',
  questions: [{ value: 100, clue: 'First person in space', answer: 'Yuri Gagarin' }],
};

describe('saved-set generation handler', () => {
  let categories: unknown[];
  let quotaFails: boolean;
  const send = jest.fn();
  const map = jest.fn();
  const profile = jest.fn();
  const bank = { categories: jest.fn(), candidates: jest.fn() };
  const converse = jest.fn();
  const fetcher = jest.fn();
  let replies: string[];
  let auditReplies: string[];
  let deps: GenerateDeps;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const transactions = (): { input: { TransactItems: any[] } }[] => send.mock.calls.map(([command]) => command).filter(command => command instanceof TransactWriteCommand) as never;

  beforeEach(() => {
    jest.clearAllMocks();
    categories = [partial];
    quotaFails = false;
    send.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1', categoryRevision: 2 } };
      if (command instanceof QueryCommand) return { Items: categories.map(category => ({ category })) };
      if (command instanceof UpdateCommand) {
        if (quotaFails) throw Object.assign(new Error('limit'), { name: 'ConditionalCheckFailedException' });
        return {};
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected command');
    });
    replies = [];
    auditReplies = [];
    converse.mockImplementation(async (system: string) =>
      (system.startsWith('You review a Jeopardy-style board') ? auditReplies : replies).shift() ?? '[]');
    profile.mockResolvedValue({ profile: { kind: 'topic', description: 'Spaceflight history.', topics: ['science.space'], answerTypes: [] } });
    map.mockImplementation(async (request: { values: QuestionValue[] }) => ({
      profile: { kind: 'topic', description: 'Spaceflight history', topics: ['science.space'], answerTypes: [] },
      categoryId: 'v1#seed:x', bankVersion: 'v1', suggestions: ['Space & astronomy'],
      selected: request.values.map(value => candidate('space', value)), missing: [], reserves: [],
    }));
    deps = {
      db: { send } as unknown as DynamoDBDocumentClient, setsTable: 'sets', bankTable: 'bank',
      bank: bank as unknown as GenerateDeps['bank'], mapper: { map, profile } as unknown as GenerateDeps['mapper'],
      model: { converse, embed: jest.fn() }, wikipedia: new Wikipedia(fetcher), grounded: false,
      limits: { perUser: 30, global: 1000 },
    };
  });

  test('checks ownership before any generation work', async () => {
    send.mockResolvedValueOnce({});
    expect(await createGenerateHandler(deps)(event({ slug: 'space-exploration' }))).toMatchObject({ statusCode: 404 });
    expect(map).not.toHaveBeenCalled();
  });

  test('fills only empty slots, keeps typed questions, and saves usage history under the active index', async () => {
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    expect(result).toMatchObject({ statusCode: 200 });
    expect(map).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Space exploration', values: [200, 300, 400, 500], orderByDifficulty: false,
      examples: [{ clue: 'First person in space', answer: 'Yuri Gagarin' }], difficulty: 'party',
    }));
    const payload = JSON.parse(String((result as { body: string }).body));
    expect(payload.interpretation).toBe('Spaceflight history.');
    expect(payload.category.questions[0]).toEqual(partial.questions[0]);
    expect(payload.category.questions.map((question: { value: number }) => question.value)).toEqual([100, 200, 300, 400, 500]);
    expect(payload.category.questions[1].bankOrigin).toMatchObject({ bankVersion: 'v1', aliases: ['Alias space 200'] });
    const [transaction] = transactions();
    const items = transaction.input.TransactItems;
    expect(items[0].Update.ExpressionAttributeValues).toEqual({ ':revision': 2, ':next': 3 });
    expect(items[1].ConditionCheck.ExpressionAttributeValues).toMatchObject({ ':version': 'v1', ':format': 'topic-index-v1' });
    expect(items[2].Put).toMatchObject({ ConditionExpression: 'category = :original', ExpressionAttributeValues: { ':original': partial } });
    expect(items).toHaveLength(3 + 4 * 2);
  });

  test('returns suggestions instead of saving when nothing relevant is found', async () => {
    map.mockImplementationOnce(async (request: { values: QuestionValue[] }) => ({
      profile: { kind: 'topic', description: 'x', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: ['Space & astronomy'], selected: [], missing: [...request.values], reserves: [],
    }));
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    expect(result).toMatchObject({ statusCode: 422 });
    expect(JSON.parse(String((result as { body: string }).body))).toMatchObject({
      reason: 'no-questions', interpretation: 'Spaceflight history.', suggestions: ['Space & astronomy'],
    });
    expect(transactions()).toHaveLength(0);
  });

  test('saves a partial fill and reports the values still missing', async () => {
    map.mockImplementationOnce(async () => ({
      profile: { kind: 'topic', description: 'x', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: [], selected: [candidate('space', 200)], missing: [300, 400, 500], reserves: [],
    }));
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    expect(JSON.parse(String((result as { body: string }).body))).toMatchObject({ missingValues: [300, 400, 500] });
  });

  test('creates a named category ordered by difficulty and rejects duplicates or invalid names', async () => {
    const handler = createGenerateHandler(deps);
    const result = await handler(event({ body: { name: '  Famous   bridges ' } }));
    expect(result).toMatchObject({ statusCode: 200 });
    expect(map).toHaveBeenCalledWith(expect.objectContaining({ name: 'Famous bridges', values: [100, 200, 300, 400, 500], orderByDifficulty: true }));
    expect(transactions()[0].input.TransactItems[2].Put).toMatchObject({
      Item: { SK: 'CATEGORY#famous-bridges' }, ConditionExpression: 'attribute_not_exists(PK)',
    });
    expect(await handler(event({ body: { name: 'SPACE exploration' } }))).toMatchObject({ statusCode: 409 });
    expect(await handler(event({ body: { name: 'x'.repeat(81) } }))).toMatchObject({ statusCode: 400 });
    expect(await handler(event({ body: { name: 'Bridges', difficulty: 'impossible' } }))).toMatchObject({ statusCode: 400 });
    expect(await handler(event({ body: { name: '!!!' } }))).toMatchObject({ statusCode: 400 });
  });

  test('a category hint steers generation but stays out of the title', async () => {
    categories = [{ ...partial, hint: 'NASA and Soviet missions' }];
    const handler = createGenerateHandler(deps);
    const filled = JSON.parse(String((await handler(event({ slug: 'space-exploration' })) as { body: string }).body));
    expect(profile).toHaveBeenLastCalledWith('Space exploration (NASA and Soviet missions)', expect.anything());
    expect(filled.category).toMatchObject({ name: 'Space exploration', hint: 'NASA and Soviet missions' });
    const created = JSON.parse(String((await handler(event({ body: { name: 'Katseye', hint: ' K-pop (girl) group ' } })) as { body: string }).body));
    expect(map).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Katseye (K-pop girl group)' }));
    expect(created.category).toMatchObject({ name: 'Katseye', slug: 'katseye', hint: 'K-pop (girl) group' });
    expect(await handler(event({ body: { name: 'Katseye', hint: 'x'.repeat(201) } }))).toMatchObject({ statusCode: 400 });
  });

  test('enforces the daily generation quota before calling the model', async () => {
    quotaFails = true;
    expect(await createGenerateHandler(deps)(event({ body: { name: 'Bridges' } }))).toMatchObject({ statusCode: 429 });
    expect(map).not.toHaveBeenCalled();
  });

  test('uses grounded questions for missing values without recording bank history for them', async () => {
    deps.grounded = true;
    map.mockImplementationOnce(async () => ({
      profile: { kind: 'topic', description: 'Spaceflight', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: [], selected: [candidate('space', 200), candidate('space', 300), candidate('space', 400)], missing: [500], reserves: [],
    }));
    const extract = 'Apollo 11 was the spaceflight that first landed humans on the Moon in 1969, commanded by Neil Armstrong. ' + 'More text. '.repeat(20);
    fetcher.mockImplementation(async (url: string) => ({
      ok: true, status: 200,
      json: async () => url.includes('generator=search')
        ? { query: { pages: [{ index: 1, title: 'Apollo 11', fullurl: 'https://en.wikipedia.org/wiki/Apollo_11' }] } }
        : url.includes('prop=extracts')
          ? { query: { pages: [{ title: 'Apollo 11', fullurl: 'https://en.wikipedia.org/wiki/Apollo_11', extract }] } }
          : { query: { pages: [] } },
    }));
    replies = [
      JSON.stringify([{ clue: 'This astronaut commanded the first crewed Moon landing mission', answer: 'Neil Armstrong', passage: 1,
        evidence: 'Apollo 11 was the spaceflight that first landed humans on the Moon in 1969, commanded by Neil Armstrong.', percentCorrect: 15 }]),
      '[[0, true]]',
    ];
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    const payload = JSON.parse(String((result as { body: string }).body));
    expect(payload).toMatchObject({ missingValues: [], generatedCount: 1 });
    expect(payload.category.questions[4]).toMatchObject({
      value: 500, answer: 'Neil Armstrong',
      bankOrigin: { bankVersion: 'generated', generated: { sourceUrl: 'https://en.wikipedia.org/wiki/Apollo_11' } },
    });
    expect(transactions()[0].input.TransactItems).toHaveLength(3 + 3 * 2);
  });

  test('refuses wordplay categories with an explanation instead of off-topic questions', async () => {
    profile.mockResolvedValueOnce({ profile: { kind: 'wordplay', description: 'Words that rhyme with cat.', topics: [], answerTypes: [] } });
    const result = await createGenerateHandler(deps)(event({ body: { name: 'Rhymes with cat' } }));
    expect(result).toMatchObject({ statusCode: 422 });
    expect(JSON.parse(String((result as { body: string }).body))).toMatchObject({ reason: 'wordplay', interpretation: 'Words that rhyme with cat.' });
    expect(map).not.toHaveBeenCalled();
  });

  test('passes difficulty through and drops a clue that gives away another answer when no reserve fits', async () => {
    const leaky = candidate('space', 300);
    leaky.question = { ...leaky.question, clue: 'Yuri Gagarin flew on this spacecraft in 1961' };
    map.mockImplementationOnce(async () => ({
      profile: { kind: 'topic', description: 'x', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: [], selected: [candidate('space', 200), leaky, candidate('space', 400), candidate('space', 500)], missing: [], reserves: [],
    }));
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration', body: { difficulty: 'classic' } }));
    expect(map).toHaveBeenCalledWith(expect.objectContaining({ difficulty: 'classic' }));
    const payload = JSON.parse(String((result as { body: string }).body));
    expect(payload.missingValues).toEqual([300]);
    expect(payload.category.questions.map((question: { value: number }) => question.value)).toEqual([100, 200, 400, 500]);
  });

  test('refills a slot the audit emptied with a grounded clue that does not cue the rest of the board', async () => {
    deps.grounded = true;
    const leaky = candidate('space', 300);
    leaky.question = { ...leaky.question, clue: 'Yuri Gagarin flew on this spacecraft in 1961' };
    map.mockImplementationOnce(async () => ({
      profile: { kind: 'topic', description: 'x', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: [], selected: [candidate('space', 200), leaky, candidate('space', 400), candidate('space', 500)], missing: [], reserves: [],
    }));
    const extract = 'Apollo 11 was the spaceflight that first landed humans on the Moon in 1969, commanded by Neil Armstrong. ' +
      'Vostok 1 carried Yuri Gagarin into orbit in 1961. ' + 'More text. '.repeat(20);
    fetcher.mockImplementation(async (url: string) => ({
      ok: true, status: 200,
      json: async () => url.includes('generator=search')
        ? { query: { pages: [{ index: 1, title: 'Apollo 11', fullurl: 'https://en.wikipedia.org/wiki/Apollo_11' }] } }
        : url.includes('prop=extracts')
          ? { query: { pages: [{ title: 'Apollo 11', fullurl: 'https://en.wikipedia.org/wiki/Apollo_11', extract }] } }
          : { query: { pages: [] } },
    }));
    replies = [
      JSON.stringify([
        { clue: 'This spacecraft carried Yuri Gagarin into orbit in 1961', answer: 'Vostok 1', passage: 1,
          evidence: 'Vostok 1 carried Yuri Gagarin into orbit in 1961.', percentCorrect: 60 },
        { clue: 'This astronaut commanded the first crewed Moon landing mission', answer: 'Neil Armstrong', passage: 1,
          evidence: 'Apollo 11 was the spaceflight that first landed humans on the Moon in 1969, commanded by Neil Armstrong.', percentCorrect: 60 },
      ]),
      '[[0, true]]',
    ];
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    const payload = JSON.parse(String((result as { body: string }).body));
    expect(payload).toMatchObject({ missingValues: [], generatedCount: 1 });
    expect(payload.category.questions[2]).toMatchObject({ value: 300, answer: 'Neil Armstrong' });
  });

  test('keeps topping up when a round writes nothing usable', async () => {
    deps.grounded = true;
    const leaky = candidate('space', 300);
    leaky.question = { ...leaky.question, clue: 'Yuri Gagarin flew on this spacecraft in 1961' };
    map.mockImplementationOnce(async () => ({
      profile: { kind: 'topic', description: 'x', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: [], selected: [candidate('space', 200), leaky, candidate('space', 400), candidate('space', 500)], missing: [], reserves: [],
    }));
    const extract = 'Apollo 11 was the spaceflight that first landed humans on the Moon in 1969, commanded by Neil Armstrong. ' +
      'More text. '.repeat(20);
    fetcher.mockImplementation(async (url: string) => ({
      ok: true, status: 200,
      json: async () => url.includes('generator=search')
        ? { query: { pages: [{ index: 1, title: 'Apollo 11', fullurl: 'https://en.wikipedia.org/wiki/Apollo_11' }] } }
        : url.includes('prop=extracts')
          ? { query: { pages: [{ title: 'Apollo 11', fullurl: 'https://en.wikipedia.org/wiki/Apollo_11', extract }] } }
          : { query: { pages: [] } },
    }));
    replies = [
      '[]',
      JSON.stringify([{ clue: 'This astronaut commanded the first crewed Moon landing mission', answer: 'Neil Armstrong', passage: 1,
        evidence: 'Apollo 11 was the spaceflight that first landed humans on the Moon in 1969, commanded by Neil Armstrong.', percentCorrect: 60 }]),
      '[[0, true]]',
    ];
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    const payload = JSON.parse(String((result as { body: string }).body));
    expect(payload).toMatchObject({ missingValues: [], generatedCount: 1 });
    expect(payload.category.questions[2]).toMatchObject({ value: 300, answer: 'Neil Armstrong' });
  });

  test('swaps a clue the model audit flags for an unused reserve', async () => {
    const reserve = candidate('reserve', 400);
    map.mockImplementationOnce(async (request: { values: QuestionValue[] }) => ({
      profile: { kind: 'topic', description: 'x', topics: [], answerTypes: [] }, categoryId: 'v1#seed:x', bankVersion: 'v1',
      suggestions: [], selected: request.values.map(value => candidate('space', value)), missing: [], reserves: [reserve],
    }));
    // Items are numbered in order: the kept $100 clue is i0, so the $500 clue is i4.
    auditReplies = [JSON.stringify([{ id: 'i4', problem: 'ambiguous', other: null }])];
    const result = await createGenerateHandler(deps)(event({ slug: 'space-exploration' }));
    const payload = JSON.parse(String((result as { body: string }).body));
    expect(payload.missingValues).toEqual([]);
    expect(payload.category.questions[4]).toMatchObject({ value: 500, answer: 'Synthetic answer reserve 400' });
    // The swapped-in clue was re-checked by a second audit call.
    expect(converse).toHaveBeenCalledTimes(2);
  });

  test('generates a random new category from a bank topic not already in the set', async () => {
    bank.categories.mockResolvedValue([
      { id: 'v1#science.space', name: 'Space exploration', slug: 'science-space' },
      { id: 'v1#geo.rivers', name: 'Rivers', slug: 'geo-rivers' },
    ]);
    bank.candidates.mockImplementation(async (category: { id: string }) =>
      ([100, 200, 300, 400, 500] as QuestionValue[]).map(value => candidate(category.id, value, category.id)));
    const result = await createGenerateHandler(deps)(event());
    expect(JSON.parse(String((result as { body: string }).body)).category.name).toBe('Rivers');
    expect(map).not.toHaveBeenCalled();
  });

  test('builds a full board atomically only in an empty set', async () => {
    const handler = createGenerateHandler(deps);
    expect(await handler(event({ path: '/sets/set-1/generate-board' }))).toMatchObject({ statusCode: 409 });
    categories = [];
    bank.categories.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ id: `v1#t${i}`, name: `Topic ${i}`, slug: `t${i}` })));
    bank.candidates.mockImplementation(async (category: { id: string }) =>
      ([100, 200, 300, 400, 500] as QuestionValue[]).map(value => candidate(category.id, value, category.id)));
    const result = await handler(event({ path: '/sets/set-1/generate-board' }));
    expect(JSON.parse(String((result as { body: string }).body)).categories).toHaveLength(5);
    const items = transactions()[0].input.TransactItems;
    expect(items[1].ConditionCheck.ExpressionAttributeValues[':format']).toBe('topic-index-v1');
    expect(items).toHaveLength(2 + 5 + 25 * 2);
  });

  test('maps an unavailable bank and concurrent edits to clear statuses', async () => {
    map.mockRejectedValueOnce(new BankUnavailableError());
    const handler = createGenerateHandler(deps);
    expect(await handler(event({ slug: 'space-exploration' }))).toMatchObject({ statusCode: 503 });
    send.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: { setId: 'set-1' } };
      if (command instanceof QueryCommand) return { Items: [{ category: partial }] };
      if (command instanceof UpdateCommand) return {};
      throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
    });
    expect(await handler(event({ slug: 'space-exploration' }))).toMatchObject({ statusCode: 409 });
  });
});
