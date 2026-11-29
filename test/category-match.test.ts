import { closestCategory, closestCategoryForSeed } from '../lambda/question-bank/category-match';

describe('closest category', () => {
  const catalog = [{ id: 'science', name: 'Science' }, { id: 'world-history', name: 'World History' }];

  test('matches case-insensitively and reports similarity', () => {
    expect(closestCategory('world HISTORY!', catalog)).toEqual({ id: 'world-history', name: 'World History', score: 1 });
    expect(closestCategory('history', catalog).score).toBeCloseTo(2 / 3);
  });

  test('returns an observable zero score when no words match', () => {
    expect(closestCategory('Obscure topic', catalog)).toEqual({ id: 'science', name: 'Science', score: 0 });
  });

  test('does not match unrelated categories solely on common words', () => {
    const other = [{ id: 'stocks', name: 'The stock exchange' }];
    expect(closestCategory('The history of dogs', other).score).toBe(0);
    expect(closestCategory('The', other).score).toBe(0);
    expect(closestCategory('The', [{ id: 'the', name: 'THE' }]).score).toBe(1);
    expect(closestCategory('History of Rome', [{ id: 'rome', name: 'Rome history' }]).score).toBe(1);
  });

  test('rejects unusable names and empty catalog', () => {
    expect(() => closestCategory('!!!', catalog)).toThrow('letter or number');
    expect(() => closestCategory('History', [])).toThrow('No categories');
  });

  test('accepts a seed whose meaningful words all appear in a sufficiently similar category', () => {
    expect(closestCategoryForSeed('History', catalog)).toEqual({
      id: 'world-history', name: 'World History', score: 2 / 3,
    });
  });

  test('rejects partial topical overlap and prefers a lower-ranked full-term match', () => {
    const categories = [
      { id: 'partial', name: 'History Rome' },
      { id: 'full', name: 'History Rome Empire Ancient Roman Kingdom' },
    ];
    expect(closestCategoryForSeed('History Rome Empire', categories)).toMatchObject({ id: 'full' });
    expect(closestCategoryForSeed('History of Dogs', [{ id: 'history', name: 'World History' }])).toBeUndefined();
  });

  test('rejects category labels that are too broad for the requested seed', () => {
    expect(closestCategoryForSeed('Science', [
      { id: 'broad', name: 'Science Technology Culture Measurement' },
    ])).toBeUndefined();
    expect(closestCategoryForSeed('the', [{ id: 'the', name: 'THE' }])).toBeUndefined();
  });
});
