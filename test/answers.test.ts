import { matchesAnswer } from '../lambda/game/answers';
import { judgeAnswer, parseVerdict } from '../lambda/game/answer-judge';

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
