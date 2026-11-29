import { createQuestionRecord } from '../lambda/question-bank/records';
import { Candidate, QuestionShortageError, selectQuestions } from '../lambda/question-bank/selection';

function candidate(id: string, value: Candidate['value'], participantLastUsedAt?: number, globalLastUsedAt?: number): Candidate {
  return {
    question: createQuestionRecord({
      source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: id },
      clue: `Synthetic clue ${id}`, answer: `Synthetic answer ${id}`,
    }),
    categoryId: 'history', value, participantLastUsedAt, globalLastUsedAt,
  };
}

describe('question selection', () => {
  test('prefers unseen questions then globally least recent and randomizes ties', () => {
    const first = candidate('a', 100, undefined, 2);
    const second = candidate('b', 100, undefined, 1);
    const repeated = candidate('c', 100, 1);
    const result = selectQuestions([first, second, repeated], 'history', [100], { randomIndex: () => 0 });
    expect(result.questions[0]).toBe(second);
    expect(result.repeatedParticipantHistory).toBe(false);
    const tied = candidate('d', 100, undefined, 1);
    expect(selectQuestions([second, tied], 'history', [100], { randomIndex: () => 0 }).questions[0]).toBe(tied);
  });

  test('relaxes participant history only when necessary and reports it', () => {
    const old = candidate('old', 100, 10);
    const recent = candidate('recent', 100, 20);
    const result = selectQuestions([recent, old], 'history', [100], { randomIndex: () => 0 });
    expect(result.questions).toEqual([old]);
    expect(result.repeatedParticipantHistory).toBe(true);
  });

  test('excludes existing and duplicate clues, wrong categories and difficulty levels', () => {
    const first = candidate('a', 100);
    const duplicate = { ...first, value: 200 as const };
    const second = candidate('b', 200);
    const wrongCategory = { ...candidate('c', 100), categoryId: 'science' };
    const replacement = candidate('d', 100);
    const result = selectQuestions([first, duplicate, second, wrongCategory, replacement], 'history', [100, 200], {
      excludedIds: new Set([first.question.id]), randomIndex: () => 0,
    });
    expect(result.questions).toEqual([replacement, second]);
  });

  test('throws an explicit shortage and never returns a partial selection', () => {
    expect(() => selectQuestions([candidate('a', 100)], 'history', [100, 200])).toThrow(QuestionShortageError);
    try {
      selectQuestions([], 'history', [100, 200]);
    } catch (error) {
      expect(error).toBeInstanceOf(QuestionShortageError);
      expect((error as QuestionShortageError).missingValues).toEqual([100, 200]);
    }
  });

  test('backtracks to avoid using a clue needed by a later difficulty', () => {
    const shared = candidate('a', 100);
    const other = candidate('b', 100, 1);
    const result = selectQuestions([shared, other, { ...shared, value: 200 }], 'history', [100, 200], {
      randomIndex: () => 0,
    });
    expect(result.questions.map(item => item.question.id)).toEqual([other.question.id, shared.question.id]);
  });

  test('avoids participant repeats when a globally unique unseen assignment exists', () => {
    const shared = candidate('a', 100);
    const alternative = candidate('b', 100);
    const repeated = candidate('c', 200, 1);
    const result = selectQuestions([shared, alternative, { ...shared, value: 200 }, repeated], 'history', [100, 200], {
      randomIndex: upper => upper - 1,
    });
    expect(result.questions.map(item => item.question.id)).toEqual([alternative.question.id, shared.question.id]);
    expect(result.repeatedParticipantHistory).toBe(false);
  });

  test('minimizes participant repeats when at least one repeat is unavoidable', () => {
    const shared = candidate('a', 100);
    const alternative = candidate('b', 100);
    const laterRepeat = candidate('c', 200, 1);
    const unavoidable = candidate('d', 300, 1);
    const result = selectQuestions([
      shared, alternative, { ...shared, value: 200 }, laterRepeat, unavoidable,
    ], 'history', [100, 200, 300], { randomIndex: upper => upper - 1 });
    expect(result.questions.map(item => item.question.id)).toEqual([
      alternative.question.id, shared.question.id, unavoidable.question.id,
    ]);
    expect(result.questions.filter(item => item.participantLastUsedAt !== undefined)).toHaveLength(1);
  });

  test('matches the exhaustive minimum repeat count for overlapping small pools', () => {
    const values = [100, 200, 300] as const;
    const questions = Array.from({ length: 5 }, (_, i) => candidate(`q${i}`, 100, i % 2 ? i : undefined));
    let seed = 41;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };
    for (let trial = 0; trial < 120; trial++) {
      const pools = values.map(value => questions.filter(() => next() % 3 !== 0)
        .map(item => ({ ...item, value })));
      const possibilities: number[] = [];
      function enumerate(index: number, used: Set<string>, repeats: number): void {
        if (index === pools.length) { possibilities.push(repeats); return; }
        for (const item of pools[index]) {
          if (used.has(item.question.id)) continue;
          used.add(item.question.id);
          enumerate(index + 1, used, repeats + (item.participantLastUsedAt === undefined ? 0 : 1));
          used.delete(item.question.id);
        }
      }
      enumerate(0, new Set(), 0);
      if (!possibilities.length) {
        expect(() => selectQuestions(pools.flat(), 'history', values, { randomIndex: () => 0 }))
          .toThrow(QuestionShortageError);
      } else {
        const selected = selectQuestions(pools.flat(), 'history', values, { randomIndex: () => 0 });
        expect(selected.questions.filter(item => item.participantLastUsedAt !== undefined)).toHaveLength(Math.min(...possibilities));
        expect(new Set(selected.questions.map(item => item.question.id)).size).toBe(values.length);
      }
    }
  });

  test('rejects invalid values and random index', () => {
    expect(() => selectQuestions([], 'history', [100, 100])).toThrow('unique');
    expect(() => selectQuestions([candidate('a', 100), candidate('b', 100)], 'history', [100], { randomIndex: () => 2 })).toThrow('invalid');
  });
});
