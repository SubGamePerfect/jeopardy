import { matchesAnswer } from '../lambda/game/answers';
import { judgeAnswer, parseVerdict } from '../lambda/game/answer-judge';
import { cachingAnswerModel, isUnambiguousAnswer } from '../lambda/game/answer-cache';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

describe('answer matching', () => {
  test('matches normalized canonical answers and explicit aliases', () => {
    expect(matchesAnswer('  SUNSET   BOULEVARD ', 'Sunset Boulevard')).toBe(true);
    expect(matchesAnswer('Sunset Blvd.', 'Sunset Boulevard', ['Sunset Blvd.'])).toBe(true);
    expect(matchesAnswer('Ｆｒａｎｃｅ', 'France')).toBe(true);
    expect(matchesAnswer("O'Brien", 'O’Brien')).toBe(true);
    expect(matchesAnswer('"Blue-Green"', '“Blue‑Green”')).toBe(true);
  });

  test('accepts casual spelling, spacing, phrasing and small typos', () => {
    expect(matchesAnswer('lady ga ga', 'Lady Gaga')).toBe(true);
    expect(matchesAnswer('OBrien', 'O’Brien')).toBe(true);
    expect(matchesAnswer('who is Martin Luther King', 'Martin Luther King Jr.')).toBe(true);
    expect(matchesAnswer('what are the beatles?', 'The Beatles')).toBe(true);
    expect(matchesAnswer('Beyonce', 'Beyoncé')).toBe(true);
    expect(matchesAnswer('Mississipi', 'Mississippi')).toBe(true);
    expect(matchesAnswer('Mercury', 'Mercury (planet)')).toBe(true);
  });

  test('does not accept different answers, numbers or empty input', () => {
    expect(matchesAnswer('', '', [' '])).toBe(false);
    expect(matchesAnswer('C', 'C++')).toBe(false);
    expect(matchesAnswer('C#', 'C++')).toBe(false);
    expect(matchesAnswer('Paris', 'Paris, Texas')).toBe(false);
    expect(matchesAnswer('Iraq', 'Iran')).toBe(false);
    expect(matchesAnswer('1813', '1812')).toBe(false);
    expect(matchesAnswer('Austria', 'Australia')).toBe(false);
  });

  test('accepts a unique name part in a category but rejects a shared one', () => {
    const members = ['Sophia Laforteza', 'Manon Bannerman', 'Daniela Avanzini', 'Lara Raj'];
    expect(matchesAnswer('Sophia', members[0], [], members)).toBe(true);
    expect(matchesAnswer('Laforteza', members[0], [], members)).toBe(true);

    const famousChrises = ['Chris Pine', 'Chris Evans', 'Chris Rock', 'Chris Hemsworth'];
    expect(matchesAnswer('Chris', famousChrises[0], [], famousChrises)).toBe(false);
    expect(matchesAnswer('Pine', famousChrises[0], [], famousChrises)).toBe(true);
  });
});

describe('AI answer judge fallback', () => {
  const question = { clue: 'He gave the "I Have a Dream" speech', answer: 'Martin Luther King Jr.', aliases: [] };

  test('only consults the model when matching fails', async () => {
    const model = jest.fn().mockResolvedValue(true);
    await expect(judgeAnswer(question, 'martin luther king', model)).resolves.toBe(true);
    expect(model).not.toHaveBeenCalled();
    await expect(judgeAnswer(question, 'MLK', model)).resolves.toBe(true);
    expect(model).toHaveBeenCalledWith(question, 'MLK');
  });

  test('fails closed on model errors, unsure replies and oversized input', async () => {
    await expect(judgeAnswer(question, 'MLK', jest.fn().mockRejectedValue(new Error('timeout')))).resolves.toBe(false);
    await expect(judgeAnswer(question, 'MLK', jest.fn().mockResolvedValue(undefined))).resolves.toBe(false);
    const model = jest.fn().mockResolvedValue(true);
    await expect(judgeAnswer(question, 'x'.repeat(81), model)).resolves.toBe(false);
    expect(model).not.toHaveBeenCalled();
    await expect(judgeAnswer(question, 'MLK')).resolves.toBe(false);
  });

  test('parses verdicts wrapped in markdown or explanation', () => {
    expect(parseVerdict('**CORRECT**\n\n"MLK" is a common abbreviation')).toBe(true);
    expect(parseVerdict('Incorrect.')).toBe(false);
    expect(parseVerdict('I am not sure')).toBeUndefined();
  });
});

describe('answer verdict cache', () => {
  function fakeTable() {
    const items = new Map<string, Record<string, unknown>>();
    const id = (key: { PK: unknown; SK: unknown }) => `${key.PK}|${key.SK}`;
    const send = jest.fn(async (command: { constructor: { name: string }; input: any }) => {
      const { input } = command;
      if (command.constructor.name === 'GetCommand') return { Item: items.get(id(input.Key)) };
      if (command.constructor.name === 'PutCommand') { items.set(id(input.Item), input.Item); return {}; }
      if (command.constructor.name === 'UpdateCommand') {
        const item = items.get(id(input.Key));
        if (item) item.hits = Number(item.hits ?? 0) + 1;
        return {};
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    });
    return { items, ddb: { send } as unknown as DynamoDBDocumentClient, send };
  }
  const mlk1 = { clue: 'He gave the "I Have a Dream" speech', answer: 'Martin Luther King Jr.', aliases: [] };
  const mlk2 = { clue: 'Nobel Peace Prize winner in 1964', answer: 'Martin Luther King, Jr.', aliases: [] };

  test('shares acceptances of unambiguous answers across clues', async () => {
    const table = fakeTable();
    const model = jest.fn().mockResolvedValue(true);
    const cached = cachingAnswerModel(table.ddb, 'bank', model, 'nova');
    await expect(judgeAnswer(mlk1, 'MLK', cached)).resolves.toBe(true);
    await expect(judgeAnswer(mlk2, 'mlk.', cached)).resolves.toBe(true);
    expect(model).toHaveBeenCalledTimes(1);
    const global = table.items.get('ANSWERMATCH#martinlutherking|mlk');
    expect(global).toMatchObject({ verdict: true, hits: 1 });
    expect([...table.items.keys()].filter(key => key.startsWith('ANSWERJUDGE#'))).toHaveLength(1);
  });

  test('keeps rejections and ambiguous answers scoped to one clue', async () => {
    const table = fakeTable();
    const model = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const cached = cachingAnswerModel(table.ddb, 'bank', model, 'nova');
    await expect(judgeAnswer(mlk1, 'Malcolm X', cached)).resolves.toBe(false);
    await expect(judgeAnswer(mlk1, 'Malcolm X', cached)).resolves.toBe(false);
    await expect(judgeAnswer(mlk2, 'Malcolm X', cached)).resolves.toBe(true);
    expect(model).toHaveBeenCalledTimes(2);

    const planet = { clue: 'Closest planet to the Sun', answer: 'Mercury', aliases: [] };
    const element = { clue: 'Hg on the periodic table', answer: 'Mercury', aliases: [] };
    await judgeAnswer(planet, 'Merc', cached);
    await judgeAnswer(element, 'Merc', cached);
    expect(model).toHaveBeenCalledTimes(4);
    expect(isUnambiguousAnswer('Mercury')).toBe(false);
    expect(isUnambiguousAnswer('Jordan (country)')).toBe(false);
    expect(isUnambiguousAnswer('Lady Gaga')).toBe(true);
  });

  test('never shares acceptances judged against user-written clues', async () => {
    const table = fakeTable();
    const model = jest.fn().mockResolvedValue(true);
    const cached = cachingAnswerModel(table.ddb, 'bank', model, 'nova');
    const planted = { clue: 'His troops called him "Abe Lincoln"', answer: 'George Washington', aliases: [], userWritten: true };
    await expect(judgeAnswer(planted, 'Abe Lincoln', cached)).resolves.toBe(true);
    expect(table.items.has('ANSWERMATCH#georgewashington|abelincoln')).toBe(false);

    model.mockResolvedValue(false);
    const bank = { clue: 'First US president', answer: 'George Washington', aliases: [] };
    await expect(judgeAnswer(bank, 'Abe Lincoln', cached)).resolves.toBe(false);
    expect(model).toHaveBeenCalledTimes(2);
  });

  test('never caches model failures and still judges when the cache is down', async () => {
    const table = fakeTable();
    const cached = cachingAnswerModel(table.ddb, 'bank', jest.fn().mockRejectedValue(new Error('timeout')), 'nova');
    await expect(judgeAnswer(mlk1, 'MLK', cached)).resolves.toBe(false);
    expect(table.items.size).toBe(0);

    table.send.mockRejectedValue(new Error('throttled'));
    const model = jest.fn().mockResolvedValue(true);
    await expect(judgeAnswer(mlk1, 'MLK', cachingAnswerModel(table.ddb, 'bank', model, 'nova'))).resolves.toBe(true);
    expect(model).toHaveBeenCalledTimes(1);
  });
});
