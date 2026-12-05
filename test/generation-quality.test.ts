import { auditAndRepair, AuditItem, deterministicAudit } from '../lambda/question-bank/board-audit';
import { ModelClient } from '../lambda/question-bank/bedrock';
import { nameTimeHint, parseContract, splitFormatHint, withinTimeRange } from '../lambda/question-bank/contract';
import { screenQuestion } from '../lambda/question-bank/answer-screen';
import { bandFor, valueForBand } from '../lambda/question-bank/selection';

describe('category contract', () => {
  test('splits a player format hint from the category name', () => {
    expect(splitFormatHint('Urban Dictionary Terms (What is the term given the definition)'))
      .toEqual({ name: 'Urban Dictionary Terms', hint: 'What is the term given the definition' });
    expect(splitFormatHint('Katseye')).toEqual({ name: 'Katseye' });
    expect(splitFormatHint('(K-pop)')).toEqual({ name: '(K-pop)' });
  });

  test('reads years and decades from category names', () => {
    expect(nameTimeHint('2025')).toEqual({ from: 2025, to: 2025 });
    expect(nameTimeHint("2010's Music")).toEqual({ from: 2010, to: 2019 });
    expect(nameTimeHint('The 90s')).toEqual({ from: 1990, to: 1999 });
    expect(nameTimeHint('Space 2001 Odyssey trivia')).toBeUndefined();
  });

  test('keeps only items that name a year inside the range', () => {
    const range = { from: 2025, to: 2025 };
    expect(withinTimeRange({ clue: 'This film won Best Picture at the 2025 Oscars', answer: 'Anora' }, range)).toBe(true);
    expect(withinTimeRange({ clue: 'This 1997 film sank at the box office', answer: 'Titanic' }, range)).toBe(false);
    expect(withinTimeRange({ clue: 'Anything at all', answer: 'x' }, undefined)).toBe(true);
    // Without a year in the text, the labeled decade decides; text years win over the label.
    const tens = { from: 2010, to: 2019 };
    expect(withinTimeRange({ clue: 'This singer released "Shake It Off"', answer: 'Taylor Swift', era: 2010 }, tens)).toBe(true);
    expect(withinTimeRange({ clue: 'This band sang "Hey Jude"', answer: 'The Beatles', era: 1960 }, tens)).toBe(false);
    expect(withinTimeRange({ clue: 'This band sang "Hey Jude"', answer: 'The Beatles' }, tens)).toBe(false);
    expect(withinTimeRange({ clue: 'This 1968 single', answer: 'Hey Jude', era: 2010 }, tens)).toBe(false);
  });

  test('binds an entity to a real search result and drops invented titles', () => {
    const results = [{ title: 'Katseye', description: 'Girl group', views: 900_000, url: 'https://en.wikipedia.org/wiki/Katseye' }];
    const profile = parseContract({
      kind: 'topic', scope: 'entity', meaning: 'Katseye, the girl group formed through Dream Academy.', entityTitle: 'Katseye',
      clueFormat: 'description-name', searchQueries: ['Dream Academy (TV series)'], exclude: ['cats', 'eyes'], topics: ['not-a-topic'],
    }, 'Katseye', undefined, results);
    expect(profile).toMatchObject({ scope: 'entity', entityTitle: 'Katseye', clueFormat: 'description-name', exclude: ['cats', 'eyes'], topics: [] });
    expect(profile.searchQueries).toEqual(['Katseye', 'Dream Academy (TV series)']);
    expect(parseContract({ meaning: 'x', scope: 'entity', entityTitle: 'Made Up' }, 'x', undefined, results).entityTitle).toBeUndefined();
  });

  test('never lets an entity be its own answer, while keeping a player format hint', () => {
    const results = [{ title: 'Katseye', description: 'Girl group', views: 900_000, url: 'https://en.wikipedia.org/wiki/Katseye' }];
    const reply = { meaning: 'Katseye, the girl group.', scope: 'entity', entityTitle: 'Katseye', answerType: 'org.band' };
    const plain = parseContract(reply, 'Katseye', undefined, results).answerType;
    expect(plain).toContain('member');
    expect(plain).toContain('never Katseye itself');
    expect(parseContract({ ...reply, answerType: 'a song title' }, 'Katseye', 'answers are songs', results).answerType)
      .toBe('a song title (never Katseye itself)');
  });

  test('fills a missing time range from the name and marks recent ranges as modern', () => {
    const profile = parseContract({ meaning: 'Pop music of the 2010s.', clueFormat: 'bogus' }, "2010's Music", 'answer is the artist', []);
    expect(profile).toMatchObject({ timeConstraint: { from: 2010, to: 2019 }, modern: true, clueFormat: 'standard', formatHint: 'answer is the artist' });
    expect(() => parseContract({ kind: 'topic' }, 'x', undefined, [])).toThrow();
  });
});

describe('answerability screen', () => {
  test.each([
    ['What happens in this tragedy?', 'Someone kills their mother', 'phrase-answer'],
    ['These two years bracket the war', '1939 and 1945', 'multi-part-answer'],
    ['Name one of the three Brontë sisters', 'Emily', 'multi-answer-clue'],
    ['What color do you associate with envy?', 'Green', 'subjective-clue'],
  ])('%s -> %s is rejected as %s', (clue, answer, reason) => {
    expect(screenQuestion({ clue, answer })).toBe(reason);
  });

  test('passes ordinary single-answer clues', () => {
    expect(screenQuestion({ clue: 'This K-pop group released "Gnarly" in 2025', answer: 'Katseye' })).toBeUndefined();
    expect(screenQuestion({ clue: 'This duo recorded "Islands in the Stream"', answer: 'Kenny Rogers and Dolly Parton' })).toBeUndefined();
  });
});

const item = (key: string, group: string, clue: string, answer: string, extra: Partial<AuditItem> = {}): AuditItem =>
  ({ key, group, value: Number(key.split(':')[1]), clue, answer, ...extra });

describe('enemy-item audit', () => {
  test('flags an answer or surname that appears in another clue, and duplicate answers', () => {
    const flags = deterministicAudit([
      item('a:100', 'Rap', 'This rapper won a Pulitzer Prize for "DAMN."', 'Kendrick Lamar'),
      item('b:200', 'Super Bowl', 'Lamar headlined this event in 2025', 'Super Bowl LIX halftime show'),
      item('c:300', 'Movies', 'This Pixar film follows Riley\'s emotions', 'Inside Out'),
      item('d:400', 'Pixar', 'This 2024 sequel set a box office record', 'Inside Out'),
    ]);
    expect(flags).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'b:200', reason: 'answer-leak', other: 'a:100' }),
      expect.objectContaining({ key: 'd:400', reason: 'duplicate-answer', other: 'c:300' }),
    ]));
  });

  test('flags the same subject twice in one category but not common words or the category name', () => {
    const flags = deterministicAudit([
      item('h:100', 'The Hunger Games', 'Katniss Everdeen hunts with this weapon', 'Bow'),
      item('h:200', 'The Hunger Games', 'In The Hunger Games, Katniss Everdeen is from this district', 'District 12'),
      item('h:300', 'The Hunger Games', 'Known as the Mockingjay, this character leads the rebellion', 'The Mockingjay\'s leader'),
    ]);
    expect(flags).toEqual([expect.objectContaining({ key: 'h:200', reason: 'repeated-subject', detail: 'katniss everdeen' })]);
  });

  test('never replaces locked items and only drops hard flags', async () => {
    const items = [
      item('a:100', 'Rap', 'This rapper won a Pulitzer Prize for "DAMN."', 'Kendrick Lamar', { locked: true }),
      item('b:200', 'Super Bowl', 'Lamar headlined this event in 2025', 'Super Bowl LIX halftime show'),
    ];
    const reserves = new Map([['b:200', [item('', 'Super Bowl', 'This team won Super Bowl LIX', 'Philadelphia Eagles')]]]);
    const swapped = await auditAndRepair(items, reserves, { onUnresolved: 'drop' });
    expect(swapped.items.map(entry => [entry.key, entry.answer])).toEqual([['a:100', 'Kendrick Lamar'], ['b:200', 'Philadelphia Eagles']]);
    expect(swapped.swapped).toBe(1);
    const dropped = await auditAndRepair(items, new Map(), { onUnresolved: 'drop' });
    expect(dropped.items.map(entry => entry.key)).toEqual(['a:100']);
    const kept = await auditAndRepair(items, new Map(), { onUnresolved: 'keep' });
    expect(kept.items).toHaveLength(2);
    expect(kept.unresolved.map(entry => entry.key)).toEqual(['b:200']);
  });

  test('falls back to deterministic checks when the model audit fails or is slow', async () => {
    const model: ModelClient = { converse: jest.fn(() => new Promise<string>(() => undefined)), embed: jest.fn() };
    const outcome = await auditAndRepair([item('a:100', 'A', 'Plain clue here', 'Alpha')], new Map(),
      { onUnresolved: 'drop', model, modelTimeoutMs: 20 });
    expect(outcome).toMatchObject({ modelChecked: false, flags: [] });
  });
});

describe('difficulty bands', () => {
  test('party plays each value one band easier and classic is unchanged', () => {
    expect([100, 200, 300, 400, 500].map(value => bandFor(value as 100))).toEqual([100, 100, 200, 300, 400]);
    expect(bandFor(300, 'classic')).toBe(300);
    expect(valueForBand(400)).toBe(500);
    expect(valueForBand(500)).toBe(500);
    expect(valueForBand(200, 'classic')).toBe(200);
  });
});
