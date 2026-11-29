import { createEvaluationSample, summarizeEvaluation } from '../lambda/question-bank/evaluation';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { CuratedQuestion } from '../lambda/question-bank/publication';

const questions: CuratedQuestion[] = Array.from({ length: 10 }, (_, index) => ({
  categoryId: 'history', value: index < 5 ? 100 : 200,
  question: createQuestionRecord({
    source: { dataset: index % 2 ? 'triviaqa' : 'quasar-t', datasetVersion: 'fixture', recordId: String(index) },
    clue: `Synthetic clue ${index}`, answer: `Synthetic answer ${index}`,
  }),
}));
const categories = [{ id: 'history', name: 'History', slug: 'history' }];

describe('stratified question evaluation', () => {
  const seed = 'a'.repeat(64);
  test('samples deterministically by source, category and difficulty independent of input order', () => {
    const sample = createEvaluationSample('test', questions, categories, 2, seed);
    const reverse = createEvaluationSample('test', [...questions].reverse(), categories, 2, seed);
    expect(reverse).toEqual(sample);
    expect(sample.populations).toHaveLength(4);
    expect(sample.items).toHaveLength(8);
    expect(sample.populations.reduce((total, item) => total + item.count, 0)).toBe(10);
    expect(sample.populations.every(item => item.sampled === 2)).toBe(true);
    expect(sample.items[0].categoryName).toBe('History');
    expect(() => createEvaluationSample('test', questions, categories, 0, seed)).toThrow('settings');
  });

  test('requires complete review and reports per-stratum intervals, narration, effort and cost', () => {
    const sample = createEvaluationSample('test', questions, categories, 2, seed);
    const reviews = sample.items.map((item, index) => ({
      key: item.key, reviewer: 'reviewer', accurate: index !== 0, categoryRelevant: true,
      difficultySuitable: true, narrationContext: index === 0 ? 'verified' : 'unavailable',
      ...(index === 0 ? { narrationFact: 'Synthetic fact', narrationSource: 'Synthetic source' } : {}),
      seconds: 30, cost: 0.02,
    }));
    const review = { sampleDigest: sample.digest, items: reviews };
    const report = summarizeEvaluation(sample, review);
    expect(report.count).toBe(8);
    expect(report.groups[0].accuracy.rate).toBe(0.5);
    expect(report.groups[0].accuracy.lower95).toBeLessThan(0.5);
    expect(report.groups[0].narrationVerified.rate).toBe(0.5);
    expect(report.groups[0].seconds).toBe(60);
    expect(report.groups[0].cost).toBe(0.04);
    expect(JSON.stringify(report)).not.toContain('Synthetic fact');
    expect(() => summarizeEvaluation(sample, { ...review, items: reviews.slice(1) })).toThrow('incomplete');
    expect(() => summarizeEvaluation(sample, { ...review, items: [...reviews, reviews[0]] })).toThrow('duplicate');
    expect(() => summarizeEvaluation(sample, { ...review, items: [{ ...reviews[0], narrationSource: '' }, ...reviews.slice(1)] }))
      .toThrow('source reference');
    expect(() => summarizeEvaluation({ ...sample, bankVersion: 'changed' }, review)).toThrow('changed');
    expect(() => summarizeEvaluation(sample, { ...review, sampleDigest: 'wrong' })).toThrow('match');
  });

  test('binds the sample to unsampled question metadata', () => {
    const sample = createEvaluationSample('test', questions, categories, 1, seed);
    const sampledIds = new Set(sample.items.map(item => item.questionId));
    const index = questions.findIndex(item => !sampledIds.has(item.question.id));
    expect(index).toBeGreaterThanOrEqual(0);
    const changed = questions.map((item, current) => current !== index ? item : {
      ...item, question: { ...item.question, sources: item.question.sources.map(source => ({
        ...source, recordId: `${source.recordId}-changed`,
      })) },
    });
    const newSample = createEvaluationSample('test', changed, categories, 1, seed);
    expect(newSample.items).toEqual(sample.items);
    expect(newSample.digest).not.toBe(sample.digest);
  });

  test('can sample by source and value across categories and aggregate reviews per stratum', () => {
    const expanded = [...questions, ...questions.map((item, index) => ({
      ...item, categoryId: 'science', question: createQuestionRecord({
        source: { dataset: index % 2 ? 'triviaqa' : 'quasar-t', datasetVersion: 'fixture', recordId: `science-${index}` },
        clue: `Science clue ${index}`, answer: `Science answer ${index}`,
      }),
    }))];
    const catalog = [...categories, { id: 'science', name: 'Science', slug: 'science' }];
    const sample = createEvaluationSample('test', expanded, catalog, 1, seed, 'source-value');
    expect(sample.stratification).toBe('source-value');
    expect(sample.populations).toHaveLength(4);
    expect(sample.items).toHaveLength(4);
    expect(sample.populations.reduce((sum, item) => sum + item.count, 0)).toBe(20);
    expect(sample.populations.every(item => item.categoryId === undefined)).toBe(true);
    expect(createEvaluationSample('test', [...expanded].reverse(), catalog, 1, seed, 'source-value')).toEqual(sample);
    const report = summarizeEvaluation(sample, { sampleDigest: sample.digest, items: sample.items.map(item => ({
      key: item.key, reviewer: 'reviewer', accurate: true, categoryRelevant: true,
      difficultySuitable: true, narrationContext: 'unavailable', seconds: 1, cost: 0,
    })) });
    expect(report.count).toBe(4);
    expect(report.groups.every(group => group.accuracy.rate === 1 && group.count >= 4)).toBe(true);
  });

  test('measures jointly playable clues and requires complete usability assessments', () => {
    const sample = createEvaluationSample('test', questions, categories, 2, seed);
    const items = sample.items.map((item, index) => ({
      key: item.key, reviewer: 'reviewer', accurate: true, categoryRelevant: true,
      difficultySuitable: true, selfContained: index !== 0, answerUsable: index !== 1,
      narrationContext: 'unavailable', seconds: 1, cost: 0,
    }));
    const report = summarizeEvaluation(sample, { sampleDigest: sample.digest, items });
    expect(report.groups[0].selfContained?.rate).toBe(0.5);
    expect(report.groups[0].answerUsable?.rate).toBe(0.5);
    expect(report.groups[0].playable?.rate).toBe(0);
    expect(report.groups[1].playable?.rate).toBe(1);
    const { selfContained: _selfContained, answerUsable: _answerUsable, ...legacy } = items[0];
    expect(() => summarizeEvaluation(sample, { sampleDigest: sample.digest, items: [legacy, ...items.slice(1)] }))
      .toThrow('every reviewed item');
    expect(() => summarizeEvaluation(sample, {
      sampleDigest: sample.digest, items: [{ ...items[0], answerUsable: undefined }, ...items.slice(1)],
    })).toThrow('Both selfContained and answerUsable');
    const legacyReport = summarizeEvaluation(sample, {
      sampleDigest: sample.digest, items: items.map(({ selfContained, answerUsable, ...item }) => item),
    });
    expect(legacyReport.groups[0].playable).toBeUndefined();
  });

  test('Wilson interval does not mistake a small perfect sample for a 95% quality guarantee', () => {
    const makeReport = (n: number) => {
      const pool: CuratedQuestion[] = Array.from({ length: n + 20 }, (_, index) => ({
        categoryId: 'history', value: 100,
        question: createQuestionRecord({
          source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: String(index) },
          clue: `Synthetic clue ${index}`, answer: `Synthetic answer ${index}`,
        }),
      }));
      const sample = createEvaluationSample('test', pool, categories, n, seed, 'source-value');
      return summarizeEvaluation(sample, { sampleDigest: sample.digest, items: sample.items.map(item => ({
        key: item.key, reviewer: 'reviewer', accurate: true, categoryRelevant: true, difficultySuitable: true,
        selfContained: true, answerUsable: true, narrationContext: 'unavailable', seconds: 0, cost: 0,
      })) });
    };
    expect(makeReport(72).groups[0].playable?.lower95).toBeLessThan(0.95);
    expect(makeReport(73).groups[0].playable?.lower95).toBeGreaterThan(0.95);
  });
});
