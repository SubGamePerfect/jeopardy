import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, BatchGetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { assignSlots } from '../lambda/question-bank/assignment';
import { checkFit, ModelClient, SeedProfile } from '../lambda/question-bank/bedrock';
import { approvedDrafts, gatherPassages, generateGroundedQuestions, pageviewPercent } from '../lambda/question-bank/grounded';
import { Wikipedia } from '../lambda/question-bank/wikipedia';
import { consumeGenerationQuota, RateLimitError, reportQuestion } from '../lambda/question-bank/limits';
import { questionFingerprint } from '../lambda/question-bank/records';
import { SeedMapper } from '../lambda/question-bank/seed-mapper';
import { EMBEDDING_DIMENSIONS, IndexRow, INDEX_FORMAT, quantize, TopicIndex } from '../lambda/question-bank/topic-index';
import { TopicBank } from '../lambda/question-bank/topic-bank';

function axis(...weights: [number, number][]): number[] {
  const vector = Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const [dimension, weight] of weights) vector[dimension] = weight;
  return vector;
}

interface Fixture {
  clue: string; answer: string; aliases?: string[]; topics: number[]; band: number; percent: number; board?: number; vector: number[];
  era?: number; audience?: number;
}

function buildIndex(fixtures: Fixture[], topics = ['science.space', 'geo.rivers']) {
  const labeled = fixtures.some(item => item.era !== undefined || item.audience !== undefined);
  const questions: IndexRow[] = fixtures.map((item, index) => {
    const row: IndexRow = [
      questionFingerprint(item.clue, item.answer), item.clue, item.answer, item.aliases ?? [], [`triviaqa|fixture|${index}`],
      item.topics, 0, item.band, item.percent, item.board ?? -1,
    ];
    if (labeled) row.push(item.era ?? 0, item.audience ?? -1);
    return row;
  });
  const vectors = new Uint8Array(fixtures.length * EMBEDDING_DIMENSIONS);
  fixtures.forEach((item, index) => vectors.set(new Uint8Array(quantize(item.vector).buffer), index * EMBEDDING_DIMENSIONS));
  const meta = { format: INDEX_FORMAT, version: 'v2', dimensions: EMBEDDING_DIMENSIONS, topics, answerTypes: ['person'], questions };
  return { meta, vectors, index: TopicIndex.decode(meta, vectors) };
}

const spaceFixtures: Fixture[] = [1, 2, 3, 4, 5].flatMap(band => [0, 1].map(copy => ({
  clue: `Space clue ${band}-${copy}`, answer: `Space answer ${band}-${copy}`, topics: [0], band, percent: 100 - band * 18 - copy,
  board: 0, vector: axis([0, 1], [1, 0.1 * copy]),
})));
const riverFixture: Fixture = { clue: 'River clue', answer: 'Nile', topics: [1], band: 3, percent: 50, vector: axis([2, 1]) };

describe('topic index', () => {
  test('rejects metadata whose rows do not match their fingerprints or vectors', () => {
    const { meta, vectors } = buildIndex([riverFixture]);
    expect(() => TopicIndex.decode({ ...meta, questions: [[...meta.questions[0]].map((v, i) => i === 2 ? 'Amazon' : v)] }, vectors)).toThrow();
    expect(() => TopicIndex.decode(meta, vectors.slice(1))).toThrow();
    expect(() => TopicIndex.decode({ ...meta, version: 'a#b' }, vectors)).toThrow();
  });

  test('decodes optional era and audience columns and rejects invalid ones', () => {
    const { meta, vectors, index } = buildIndex([{ ...riverFixture, era: 2010, audience: 1 }]);
    expect(index.questions[0]).toMatchObject({ era: 2010, audience: 'pop-culture' });
    expect(buildIndex([{ ...riverFixture, era: 0, audience: -1 }]).index.questions[0]).not.toHaveProperty('era');
    expect(buildIndex([riverFixture]).index.questions[0]).not.toHaveProperty('audience');
    const withColumn = (column: number, value: number) => ({ ...meta, questions: [meta.questions[0].map((v, i) => i === column ? value : v)] });
    expect(() => TopicIndex.decode(withColumn(10, 2015), vectors)).toThrow();
    expect(() => TopicIndex.decode(withColumn(11, 3), vectors)).toThrow();
  });

  test('party boards prefer modern and pop-culture questions and push specialist ones back; classic ignores labels', async () => {
    const fixtures: Fixture[] = [0, 1, 2, 3, 4, 5].map(copy => ({
      clue: `Label clue ${copy}`, answer: `Label answer ${copy}`, topics: [0], band: 1, percent: 90, board: 0, vector: axis([0, 1]),
      ...[{ audience: 2 }, { audience: 2 }, { era: 2010, audience: 1 }, { era: 2000, audience: 1 }, { audience: 0 }, { audience: 0 }][copy],
    }));
    const { index } = buildIndex(fixtures);
    const { db } = fakeDb({});
    const order = async (difficulty: 'party' | 'classic') => {
      const bank = new TopicBank(db, 'bank', { load: async () => index }, { random: () => 0 });
      jest.spyOn(bank, 'active').mockResolvedValue(index);
      jest.spyOn(bank, 'exclusions').mockResolvedValue(new Set());
      const chosen = await bank.candidates({ id: 'v2#science.space', name: 'Space', slug: 'space' }, [100], 'u', difficulty);
      return chosen.map(candidate => candidate.question.answer);
    };
    const party = await order('party');
    expect(party.slice(0, 2).sort()).toEqual(['Label answer 2', 'Label answer 3']);
    expect(party.slice(-2).sort()).toEqual(['Label answer 0', 'Label answer 1']);
    expect((await order('classic')).slice(0, 2)).toEqual(['Label answer 0', 'Label answer 1']);
  });

  test('ranks by embedding similarity with topic bonuses and honours exclusions', () => {
    const { index } = buildIndex([...spaceFixtures, riverFixture]);
    const query = quantize(axis([0, 0.2], [2, 1]));
    const [top] = index.search(query, { limit: 3 });
    expect(top.question.record.answer).toBe('Nile');
    const boosted = index.search(quantize(axis([0, 0.5], [2, 0.5])), { topics: ['science.space'], limit: 1 });
    expect(boosted[0].question.topics).toEqual(['science.space']);
    const excluded = index.search(query, { limit: 1, exclude: new Set([questionFingerprint('River clue', 'Nile')]) });
    expect(excluded[0].question.record.answer).not.toBe('Nile');
    expect(index.boardPool('science.space')).toHaveLength(10);
    expect(index.boardPool('geo.rivers')).toHaveLength(0);
  });

  test('board candidates never share an answer across values', async () => {
    const fixtures: Fixture[] = [1, 2, 3, 4, 5].flatMap(band => [0, 1].map(copy => ({
      clue: `Board clue ${band}-${copy}`, answer: copy ? `Answer ${band}` : 'Mars', topics: [0], band, percent: 100 - band * 18,
      board: 0, vector: axis([0, 1]),
    })));
    const { index } = buildIndex(fixtures);
    const { db } = fakeDb({});
    const bank = new TopicBank(db, 'bank', { load: async () => index });
    jest.spyOn(bank, 'active').mockResolvedValue(index);
    jest.spyOn(bank, 'exclusions').mockResolvedValue(new Set());
    const chosen = await bank.candidates({ id: 'v2#science.space', name: 'Space', slug: 'space' }, [100, 200, 300, 400, 500], 'u');
    expect(chosen.filter(candidate => candidate.question.answer === 'Mars')).toHaveLength(1);
  });
});

describe('slot assignment', () => {
  test('finds the global minimum rather than a greedy choice and reports infeasibility', () => {
    const costs = [[1, 2], [1, 100]];
    expect(assignSlots(2, 2, (slot, candidate) => costs[slot][candidate])).toEqual([1, 0]);
    expect(assignSlots(2, 2, (_, candidate) => candidate === 0 ? 1 : undefined)).toBeUndefined();
  });
});

describe('fit check', () => {
  const items = [{ id: 'a', clue: 'c1', answer: 'a1' }, { id: 'b', clue: 'c2', answer: 'a2' }, { id: 'c', clue: 'c3', answer: 'a3' }];
  const model = (reply: string): ModelClient => ({ converse: jest.fn().mockResolvedValue(reply), embed: jest.fn() });
  test('accepts only explicit true verdicts and rejects replies covering too few questions', async () => {
    expect(await checkFit(model('```json\n[["q0", true], ["q1", false]]\n```'), { name: 'x', description: 'y' }, items)).toEqual(new Set(['a']));
    await expect(checkFit(model('[]'), { name: 'x', description: 'y' }, items)).rejects.toThrow();
  });

  test('asks for present-day examples only in modern categories', async () => {
    const profile: SeedProfile = { kind: 'topic', description: 'Slang terms', topics: [], answerTypes: [] };
    const prompts = async (modern: boolean) => {
      const client = model('[["q0", true], ["q1", true], ["q2", true]]');
      await checkFit(client, { name: 'Urban Dictionary Terms', description: 'Slang terms', profile: { ...profile, modern } }, items);
      return (client.converse as jest.Mock).mock.calls[0][1] as string;
    };
    expect(await prompts(true)).toContain('RECENT:');
    expect(await prompts(false)).not.toContain('RECENT:');
  });
});

function fakeDb(handlers: { usage?: Record<string, number> } = {}) {
  const store = new Map<string, Record<string, unknown>>();
  const send = jest.fn(async (command: unknown) => {
    if (command instanceof GetCommand) return { Item: store.get(JSON.stringify(command.input.Key)) };
    if (command instanceof PutCommand) {
      store.set(JSON.stringify({ PK: command.input.Item!.PK, SK: command.input.Item!.SK }), command.input.Item!);
      return {};
    }
    if (command instanceof QueryCommand) return { Items: [] };
    if (command instanceof BatchGetCommand) {
      const [table, request] = Object.entries(command.input.RequestItems!)[0];
      return { Responses: { [table]: (request.Keys ?? []).flatMap(key => {
        const at = handlers.usage?.[`${key.PK}|${key.SK}`];
        return at === undefined ? [] : [{ ...key, lastUsedAt: at }];
      }) } };
    }
    throw new Error(`Unexpected ${(command as object).constructor.name}`);
  });
  return { send, db: { send } as unknown as DynamoDBDocumentClient };
}

describe('seed mapper', () => {
  function setup(fitReply: (user: string) => string, usage: Record<string, number> = {}) {
    const { index } = buildIndex([...spaceFixtures, riverFixture]);
    const { db, send } = fakeDb({ usage });
    const bank = new TopicBank(db, 'bank', { load: async () => index });
    jest.spyOn(bank, 'active').mockResolvedValue(index);
    const converse = jest.fn(async (system: string, user: string) => system.includes('interpret')
      ? JSON.stringify({ kind: user.includes('Rhymes') ? 'wordplay' : 'topic', description: 'Space exploration', topics: ['science.space'], answerTypes: [] })
      : fitReply(user));
    const model: ModelClient = { converse, embed: jest.fn(async () => axis([0, 1])) };
    return { mapper: new SeedMapper(bank, model, db, 'bank', { random: () => 0.5 }), converse, send };
  }

  test('fills each value with an accepted question near its difficulty band', async () => {
    const { mapper } = setup(user => JSON.stringify([...user.matchAll(/"id":"(q\d+)"/g)].map(match => [match[1], true])));
    const result = await mapper.map({ name: 'Space', values: [100, 300, 500], userIds: ['u'], excludedIds: new Set(), difficulty: 'classic' });
    expect(result.missing).toEqual([]);
    expect(result.selected.map(item => [item.value, item.question.clue.split(' ')[2][0]])).toEqual([[100, '1'], [300, '3'], [500, '5']]);
    expect(result.categoryId).toMatch(/^v2#seed:/);
    // Party plays each value one band easier.
    const party = await mapper.map({ name: 'Space', values: [100, 300, 500], userIds: ['u'], excludedIds: new Set() });
    expect(party.selected.map(item => [item.value, item.question.clue.split(' ')[2][0]])).toEqual([[100, '1'], [300, '2'], [500, '4']]);
  });

  test('marks values missing when the fit check rejects candidates and prefers questions the player has not seen', async () => {
    const seen = questionFingerprint('Space clue 2-0', 'Space answer 2-0');
    const { mapper } = setup(user => JSON.stringify([...user.matchAll(/"id":"(q\d+)","q":"([^"]+)"/g)]
      .map(match => [match[1], match[2].startsWith('Space clue 2')])), { [`QUESTION#${seen}|USER#u`]: 5 });
    const result = await mapper.map({ name: 'Space', values: [200, 400], userIds: ['u'], excludedIds: new Set(), difficulty: 'classic' });
    expect(result.selected.map(item => item.question.clue)).toEqual(['Space clue 2-1']);
    expect(result.missing).toEqual([400]);
  });

  test('never shortlists two questions with the same answer or an answer the category already has', async () => {
    const { index } = buildIndex([
      { clue: 'Hogwarts headmaster', answer: 'Professor Dumbledore', aliases: ['Albus Dumbledore'], topics: [0], band: 1, percent: 90, vector: axis([0, 1]) },
      { clue: 'Owner of the Elder Wand', answer: 'Albus Dumbledore', topics: [0], band: 2, percent: 70, vector: axis([0, 1]) },
      { clue: 'Fawkes belongs to him', answer: 'The Albus Dumbledore', topics: [0], band: 3, percent: 50, vector: axis([0, 1]) },
      { clue: 'Boy who lived', answer: 'Harry Potter', topics: [0], band: 4, percent: 30, vector: axis([0, 1]) },
      { clue: 'Hermione cat', answer: 'Crookshanks', topics: [0], band: 5, percent: 10, vector: axis([0, 1]) },
    ]);
    const { db } = fakeDb({});
    const bank = new TopicBank(db, 'bank', { load: async () => index });
    jest.spyOn(bank, 'active').mockResolvedValue(index);
    const converse = jest.fn(async (system: string, user: string) => system.includes('interpret')
      ? JSON.stringify({ kind: 'topic', description: 'Harry Potter', topics: ['science.space'], answerTypes: [] })
      : JSON.stringify([...user.matchAll(/"id":"(q\d+)"/g)].map(match => [match[1], true])));
    const mapper = new SeedMapper(bank, { converse, embed: jest.fn(async () => axis([0, 1])) }, db, 'bank', { random: () => 0.5 });
    const result = await mapper.map({
      name: 'Hogwarts', values: [100, 200, 300, 400, 500], userIds: ['u'], excludedIds: new Set(),
      examples: [{ clue: 'Scar-headed wizard', answer: 'harry potter' }],
    });
    expect(result.selected.map(item => item.question.answer).sort()).toEqual(['Crookshanks', 'Professor Dumbledore']);
  });

  test('shortlists a distinct question ahead of near-duplicates of an earlier pick', async () => {
    const clones: Fixture[] = Array.from({ length: 14 }, (_, i) => ({
      clue: `Clone clue ${i}`, answer: `Clone answer ${i}`, topics: [0], band: 1, percent: 90, vector: axis([0, 1], [1, 0.01 * i]),
    }));
    const distinct: Fixture = { clue: 'Distinct clue', answer: 'Distinct answer', topics: [0], band: 1, percent: 90, vector: axis([0, 0.6], [3, 0.8]) };
    const { index } = buildIndex([...clones, distinct]);
    const { db } = fakeDb({});
    const bank = new TopicBank(db, 'bank', { load: async () => index });
    jest.spyOn(bank, 'active').mockResolvedValue(index);
    const shortlisted: string[] = [];
    const converse = jest.fn(async (system: string, user: string) => {
      if (system.includes('interpret')) return JSON.stringify({ kind: 'topic', description: 'Space', topics: [], answerTypes: [] });
      const ids = [...user.matchAll(/"q":"([^"]+)"/g)].map(match => match[1]);
      shortlisted.push(...ids);
      return JSON.stringify(ids.map((_, i) => [`q${i}`, true]));
    });
    const mapper = new SeedMapper(bank, { converse, embed: jest.fn(async () => axis([0, 1])) }, db, 'bank', { random: () => 0.5 });
    await mapper.map({ name: 'Space', values: [100], userIds: ['u'], excludedIds: new Set(), difficulty: 'classic' });
    expect(shortlisted.slice(0, 2)).toEqual(['Clone clue 0', 'Distinct clue']);
    expect(shortlisted).toHaveLength(12);
  });

  test('caches seed profiles and returns wordplay seeds as entirely missing', async () => {
    const { mapper, converse } = setup(() => '[]');
    const result = await mapper.map({ name: 'Rhymes with cat', values: [100, 200], userIds: ['u'], excludedIds: new Set() });
    expect(result).toMatchObject({ selected: [], missing: [100, 200] });
    await mapper.map({ name: 'rhymes  WITH cat', values: [100], userIds: ['u'], excludedIds: new Set() });
    expect(converse).toHaveBeenCalledTimes(1);
  });
});

describe('generation limits and reports', () => {
  const conditional = () => Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });

  test('rejects generation past the per-user or global daily limit', async () => {
    const send = jest.fn().mockRejectedValueOnce(conditional());
    const db = { send } as unknown as DynamoDBDocumentClient;
    await expect(consumeGenerationQuota(db, 't', 'u', { perUser: 3, global: 10 })).rejects.toEqual(new RateLimitError('user'));
    send.mockReset().mockResolvedValueOnce({}).mockRejectedValueOnce(conditional());
    await expect(consumeGenerationQuota(db, 't', 'u', { perUser: 3, global: 10 })).rejects.toMatchObject({ scope: 'global' });
    expect((send.mock.calls[0][0] as UpdateCommand).input.Key).toMatchObject({ PK: 'LIMIT#USER#u' });
  });

  test('counts one report per user and excludes a question at the threshold', async () => {
    const send = jest.fn(async (command: unknown) => command instanceof UpdateCommand && command.input.ReturnValues
      ? { Attributes: { reporters: 3 } } : {});
    const db = { send } as unknown as DynamoDBDocumentClient;
    expect(await reportQuestion(db, 't', { questionId: 'q', userId: 'u', reason: 'wrong-answer', threshold: 3 }))
      .toEqual({ excluded: true, duplicate: false });
    expect(send.mock.calls.some(([command]) => command instanceof PutCommand && command.input.Item?.PK === 'EXCLUDED')).toBe(true);
    send.mockImplementationOnce(async () => { throw conditional(); });
    expect(await reportQuestion(db, 't', { questionId: 'q', userId: 'u', reason: 'other', threshold: 3 }))
      .toEqual({ excluded: false, duplicate: true });
  });
});

describe('index build helpers', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { percentBands, boardTopicFor, polishedClue, casedAnswer, unrepairedCasing } = require('../bin/topic-bank-build') as typeof import('../bin/topic-bank-build');
  test('uses a copy-edited clue only when it is similar in length and does not reveal the answer', () => {
    expect(polishedClue("Who Recorded Ther Album `` Diva ''", 'Who recorded the album "Diva"?', 'Annie Lennox')).toBe('Who recorded the album "Diva"?');
    expect(polishedClue('Who sang Diva?', 'Annie Lennox sang which album, Diva?', 'Annie Lennox')).toBe('Who sang Diva?');
    expect(polishedClue('What is the capital of the largest country in South America by area', 'Capital?', 'Brasília'))
      .toBe('What is the capital of the largest country in South America by area');
  });
  test('repairs all-caps or lowercase source answers', () => {
    expect(casedAnswer('SALVADOR DALI', ['Salvador Dalí', 'Dali'])).toBe('Salvador Dalí');
    expect(casedAnswer('roy lichtenstein', ['Roy Lichtenstein'])).toBe('Roy Lichtenstein');
    expect(casedAnswer('THE ROLLING STONES', [])).toBe('The Rolling Stones');
    expect(casedAnswer('NASA', [])).toBe('NASA');
    expect(casedAnswer('photosynthesis', [])).toBe('photosynthesis');
    expect(casedAnswer('iPhone', ['IPHONE'])).toBe('iPhone');
    expect(['alec guiness', 'FLOURINE'].map(unrepairedCasing)).toEqual([true, true]);
    expect(['ABBA', '20 feet', 'photosynthesis', 'Alec Guinness'].map(unrepairedCasing)).toEqual([false, false, false, false]);
  });
  test('keeps tied estimates in one band and gives easier questions lower values', () => {
    const bands = percentBands([95, 95, 80, 80, 55, 55, 35, 35, 15, 5]);
    expect([95, 80, 55, 35, 15, 5].map(percent => bands.get(percent))).toEqual([1, 2, 3, 4, 5, 5]);
  });
  test('uses a tagged topic only when its centroid is among the nearest', () => {
    const similarities = Float32Array.from([0.9, 0.1, 0.8, 0.7, 0.2]);
    expect(boardTopicFor([1, 2], similarities)).toBe(2);
    expect(boardTopicFor([4], similarities)).toBe(-1);
  });
});

describe('grounded generation', () => {
  const intro = 'Cluedo is a murder mystery game for three to six players. Monopoly was first published by Parker Brothers in 1935.';
  const history = 'Chess is played on a board of 64 squares and has been played for centuries in many countries around the world. A board game moves pieces on a marked surface.';
  const extract = `${intro}\n== History ==\n${history}\n== References ==\nCluedo reference list that must never be used as a passage at all.`;
  const fetcher = jest.fn(async (url: string) => ({
    ok: true, status: 200,
    json: async () => url.includes('generator=search')
      ? { query: { pages: [{ index: 1, title: 'Board game', fullurl: 'https://en.wikipedia.org/wiki/Board_game' }] } }
      : url.includes('prop=extracts')
        ? { query: { pages: [{ title: 'Board game', fullurl: 'https://en.wikipedia.org/wiki/Board_game', extract }] } }
        : { query: { pages: [{ title: 'Cluedo', pageviews: { a: 300_000 } }] } },
  }));
  const wikipedia = new Wikipedia(fetcher);
  const profile: SeedProfile = { kind: 'topic', description: 'Questions about board games.', topics: [], answerTypes: [] };
  const draft = (clue: string, answer: string, evidence: string, passage: number, percentCorrect = 80) =>
    ({ clue, answer, passage, evidence, percentCorrect });

  test('reads article sections but skips reference lists', async () => {
    const passages = await gatherPassages(wikipedia, 'Board Games', profile, () => 0);
    expect(passages.map(passage => passage.heading)).toEqual(['Introduction', 'History']);
  });

  test('reads the sections that match the category before unrelated ones', async () => {
    const sections = `${intro}\n== Lawsuits ==\nThe publisher faced lawsuits in court over tax matters in several countries for many years after a merger.` +
      `\n== Popular games ==\nPopular board games include chess, checkers and many other classic board games played around the world.`;
    const pageFetcher = jest.fn(async (url: string) => ({
      ok: true, status: 200,
      json: async () => url.includes('generator=search')
        ? { query: { pages: [{ index: 1, title: 'Board game', fullurl: 'https://en.wikipedia.org/wiki/Board_game' }] } }
        : { query: { pages: [{ title: 'Board game', fullurl: 'https://en.wikipedia.org/wiki/Board_game', extract: sections }] } },
    }));
    const passages = await gatherPassages(new Wikipedia(pageFetcher), 'Board Games', profile, () => 0);
    expect(passages.map(passage => passage.heading)).toEqual(['Introduction', 'Popular games', 'Lawsuits']);
  });

  test('never reads a page the category excludes', async () => {
    const passages = await gatherPassages(wikipedia, 'Board Games', { ...profile, exclude: ['Board game'] }, () => 0);
    expect(passages).toEqual([]);
  });

  test('reads example articles for a brand, searched with the category name, and one page per title', async () => {
    const searches: string[] = [];
    const page = (title: string) => ({ title, fullurl: `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}` });
    const brandFetcher = jest.fn(async (url: string) => {
      const params = new URL(url).searchParams;
      if (params.get('generator') === 'search') searches.push(params.get('gsrsearch')!);
      return {
        ok: true, status: 200,
        json: async () => params.get('generator') === 'search'
          ? { query: { pages: params.get('gsrsearch')!.startsWith('Descendants')
            ? [{ index: 1, ...page('Descendants (2015 film)') }]
            : [{ index: 1, ...page('Disney Channel') }, { index: 2, ...page('The Descendants') }] } }
          : { query: { pages: [{ ...page(params.get('titles')!), extract: `${params.get('titles')} ${history}` }] } },
      };
    });
    const brand: SeedProfile = { ...profile, scope: 'entity', entityTitle: 'Disney Channel', include: ['Descendants'] };
    const passages = await gatherPassages(new Wikipedia(brandFetcher), 'Disney Channel Movies', brand, () => 0);
    expect(searches).toContain('Descendants Disney Channel Movies');
    expect([...new Set(passages.map(passage => passage.title))]).toEqual(['Disney Channel', 'Descendants (2015 film)']);
  });

  test('keeps only screened, verified drafts, retries after a malformed reply and returns extras as reserves', async () => {
    const replies = [
      '[{"clue": "unterminated',
      JSON.stringify([
        draft('This murder mystery game is played by three to six players.', 'Cluedo', 'Cluedo is a murder mystery game for three to six players.', 1),
        draft('This kind of thing is what you play Cluedo and Monopoly on.', 'Board game', 'Cluedo is a murder mystery game for three to six players.', 1),
        draft('As of today, this game was published by Parker Brothers in 1935.', 'Monopoly', 'Monopoly was first published by Parker Brothers in 1935.', 1),
        draft('This game is played on a board of 64 squares by two people.', 'Chess', 'Chess is played on a board of 64 squares.', 2, 30),
        draft('Name one of the games played on a board of 64 squares.', 'Checkers', 'Chess is played on a board of 64 squares.', 2),
        draft('This game is said to have been invented by aliens long ago.', 'Go', 'Go was invented by aliens.', 2),
      ]),
      '[[0, true], [1, true]]',
    ];
    const model: ModelClient = { converse: jest.fn(async () => replies.shift()!), embed: jest.fn() };
    const out = await generateGroundedQuestions(model, wikipedia, { name: 'Board Games', profile }, [100],
      { difficulty: 'classic', random: () => 0 });
    expect(out.selected.map(question => [question.value, question.answer])).toEqual([[100, 'Cluedo']]);
    expect(out.selected[0]).toMatchObject({ sourceTitle: 'Board game', sourceUrl: 'https://en.wikipedia.org/wiki/Board_game' });
    expect(out.reserves.map(question => question.answer)).toEqual(['Chess']);
    expect(model.converse).toHaveBeenCalledTimes(3);
  });

  test('accepts verdicts given in input order without indexes', async () => {
    const replies = [
      JSON.stringify([
        draft('This murder mystery game is played by three to six players.', 'Cluedo', 'Cluedo is a murder mystery game for three to six players.', 1),
        draft('This game is played on a board of 64 squares by two people.', 'Chess', 'Chess is played on a board of 64 squares.', 2, 30),
      ]),
      '[false, true]',
    ];
    const model: ModelClient = { converse: jest.fn(async () => replies.shift() ?? '[]'), embed: jest.fn() };
    const out = await generateGroundedQuestions(model, wikipedia, { name: 'Board Games', profile }, [100],
      { difficulty: 'classic', random: () => 0 });
    expect(out.selected.map(question => question.answer)).toEqual(['Chess']);
  });

  test('drops a verified draft whose clue names another kept answer', async () => {
    const replies = [
      JSON.stringify([
        draft('This murder mystery game is played by three to six players.', 'Cluedo', 'Cluedo is a murder mystery game for three to six players.', 1),
        draft('This game is played on a board of 64 squares, unlike Cluedo.', 'Chess', 'Chess is played on a board of 64 squares.', 2, 30),
      ]),
      '[[0, true], [1, true]]',
    ];
    const model: ModelClient = { converse: jest.fn(async () => replies.shift() ?? '[]'), embed: jest.fn() };
    const out = await generateGroundedQuestions(model, wikipedia, { name: 'Board Games', profile }, [100],
      { difficulty: 'classic', random: () => 0 });
    expect([...out.selected, ...out.reserves].map(question => question.answer)).toEqual(['Cluedo']);
  });

  test('lets a clue mention an answer that was only tried, not kept on the board', async () => {
    const replies = [
      JSON.stringify([
        draft('Unlike Monopoly, this game is played on a board of 64 squares by two people.', 'Chess', 'Chess is played on a board of 64 squares.', 2, 30),
      ]),
      '[[0, true]]',
    ];
    const model: ModelClient = { converse: jest.fn(async () => replies.shift() ?? '[]'), embed: jest.fn() };
    const out = await generateGroundedQuestions(model, wikipedia, { name: 'Board Games', profile }, [100],
      { difficulty: 'classic', random: () => 0, forbiddenAnswers: ['Monopoly', 'Board game'], boardAnswers: ['Board game'] });
    expect(out.selected.map(question => question.answer)).toEqual(['Chess']);
  });

  test('keeps the most drafts that cannot give each other away', async () => {
    const replies = [
      JSON.stringify([
        draft('This murder mystery game is played by three to six players.', 'Cluedo', 'Cluedo is a murder mystery game for three to six players.', 1),
        draft('Older than Cluedo, this game was first published by Parker Brothers in 1935.', 'Monopoly', 'Monopoly was first published by Parker Brothers in 1935.', 1),
        draft('Unlike Cluedo, this game is played on a board of 64 squares by two people.', 'Chess', 'Chess is played on a board of 64 squares.', 2, 30),
      ]),
      '[[0, true], [1, true], [2, true]]',
    ];
    const model: ModelClient = { converse: jest.fn(async () => replies.shift() ?? '[]'), embed: jest.fn() };
    const out = await generateGroundedQuestions(model, wikipedia, { name: 'Board Games', profile }, [100, 200],
      { difficulty: 'classic', random: () => 0 });
    expect(out.selected.map(question => question.answer).sort()).toEqual(['Chess', 'Monopoly']);
  });

  test('rejects an answer that is the category concept page itself', async () => {
    const replies = [
      JSON.stringify([
        draft('This kind of tabletop pastime moves pieces on a marked surface.', 'Board game', 'A board game moves pieces on a marked surface.', 2),
        draft('This murder mystery game is played by three to six players.', 'Cluedo', 'Cluedo is a murder mystery game for three to six players.', 1),
      ]),
      '[[0, true]]',
    ];
    const model: ModelClient = { converse: jest.fn(async () => replies.shift() ?? '[]'), embed: jest.fn() };
    const out = await generateGroundedQuestions(model, wikipedia, { name: 'Tabletop Games', profile }, [100],
      { difficulty: 'classic', random: () => 0 });
    expect(out.selected.map(question => question.answer)).toEqual(['Cluedo']);
  });

  test('says why nothing was written', async () => {
    const run = async (replies: string[]) => generateGroundedQuestions(
      { converse: jest.fn(async () => replies.shift() ?? '[]'), embed: jest.fn() }, wikipedia,
      { name: 'Board Games', profile }, [100], { difficulty: 'classic', random: () => 0 });
    const rejected = await run([JSON.stringify([
      draft('This murder mystery game is played by three to six players.', 'Cluedo', 'Cluedo is a murder mystery game for three to six players.', 1),
    ]), '[[0, false]]']);
    expect(rejected).toMatchObject({ selected: [], empty: 'none-approved' });
    expect((await run(['[{"clue": "unterminated', 'not json'])).empty).toBe('no-drafts');
  });

  test('maps pageviews to a bounded percent-correct estimate', () => {
    expect(pageviewPercent(0)).toBe(5);
    expect(pageviewPercent(1_000_000)).toBeCloseTo(80, 0);
    expect(pageviewPercent(1e12)).toBe(95);
  });

  test('reads verifier approvals in the shapes Nova returns', () => {
    const approved = (reply: string) => [...approvedDrafts(reply, 3)].sort();
    expect(approved('[[0, true], [1, false], [2, true]]')).toEqual([0, 2]);
    expect(approved('```json\n[{"index": 0, "verdict": false}, {"index": 1, "approved": true}, {"index": 2, "verdict": "true"}]\n```')).toEqual([1, 2]);
    expect(approved('[true, false, true]')).toEqual([0, 2]);
    expect(approved('[\n  {"index": 0, true},\n  {"index": 1, false},\n  [2, tr')).toEqual([0]);
    expect(approved('[[7, true], {"index": 1, "a": true, "b": true}, true]')).toEqual([]);
  });
});
