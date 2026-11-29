import { matchesAnswer } from '../lambda/game/answers';

describe('answer matching', () => {
  test('matches normalized canonical answers and explicit aliases', () => {
    expect(matchesAnswer('  SUNSET   BOULEVARD ', 'Sunset Boulevard')).toBe(true);
    expect(matchesAnswer('Sunset Blvd.', 'Sunset Boulevard', ['Sunset Blvd.'])).toBe(true);
    expect(matchesAnswer('Ｆｒａｎｃｅ', 'France')).toBe(true);
    expect(matchesAnswer("O'Brien", 'O’Brien')).toBe(true);
    expect(matchesAnswer('"Blue-Green"', '“Blue‑Green”')).toBe(true);
    expect(matchesAnswer('OBrien', 'O’Brien')).toBe(false);
  });

  test('does not infer equivalence or accept empty answers', () => {
    expect(matchesAnswer('', '', [' '])).toBe(false);
    expect(matchesAnswer('C', 'C++')).toBe(false);
    expect(matchesAnswer('Paris', 'Paris, Texas')).toBe(false);
  });
});
