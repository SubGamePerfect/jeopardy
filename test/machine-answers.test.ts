import { matchesAnswer } from '../lambda/game/answers';
import { machineAnswerAliases } from '../lambda/question-bank/machine-answers';

describe('machine-prepared answer variants', () => {
  test('generates narrow numeric variants for exact matching', () => {
    expect(machineAnswerAliases('How many times?', 'none')).toEqual(['0', 'zero']);
    expect(machineAnswerAliases('How many?', '0')).toEqual(['zero', 'none']);
    expect(machineAnswerAliases('How many?', 'five')).toEqual(['5']);
    expect(machineAnswerAliases('What number?', '5')).toEqual(['five']);
    expect(matchesAnswer('0', 'none', machineAnswerAliases('How many times?', 'none'))).toBe(true);
    expect(matchesAnswer('five', '5', machineAnswerAliases('What number?', '5'))).toBe(true);
    expect(matchesAnswer('DC', 'D.C.', machineAnswerAliases('Which district?', 'D.C.'))).toBe(true);
    expect(matchesAnswer('A person', 'A person.', machineAnswerAliases('Who?', 'A person.'))).toBe(true);
  });

  test('does not infer variants for general words or non-count none', () => {
    expect(machineAnswerAliases('Who was it?', 'none')).toEqual([]);
    expect(machineAnswerAliases('What was the book?', 'One')).toEqual([]);
    expect(machineAnswerAliases('What number?', '11')).toEqual([]);
    expect(machineAnswerAliases('What number?', '01')).toEqual([]);
    expect(machineAnswerAliases('Who?', 'Dr. Smith')).toEqual([]);
  });
});
