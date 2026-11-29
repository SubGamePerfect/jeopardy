import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { prepareOperatorInput, validateOperatorPublication } from '../lambda/question-bank/operator';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const datasets = ['triviaqa', 'searchqa', 'quasar-t'] as const;
function fixture() {
  const categories = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `Category ${i}`, slug: `c${i}` }));
  const records = categories.flatMap((category, i) => QUESTION_VALUES.map(value => {
    const id = `${i}-${value}`;
    const question = `Synthetic clue ${id}`;
    const answer = `Synthetic answer ${id}`;
    const dataset = datasets[i % 3];
    const record = dataset === 'triviaqa' ? { QuestionId: id, Question: question, Answer: { Value: answer } } :
      dataset === 'quasar-t' ? { uid: id, question, answer } :
        { question, answer, category: 'History', value: '$200', round: 'Jeopardy', air_date: '2000-01-01', show_number: 1 };
    return { dataset, version: 'fixture', recordId: id, categoryId: category.id, value, record };
  }));
  return {
    version: 'bank-1',
    clearances: datasets.map(dataset => ({ dataset, version: 'fixture', rightsEvidence: 'test only', approvedBy: 'test' })),
    categories, records,
  };
}

describe('operator curation workflow', () => {
  test('validates a complete synthetic bank and reports per-slot counts', () => {
    const result = prepareOperatorInput(fixture());
    expect(result.questions).toHaveLength(25);
    expect(result.rejected).toEqual([]);
    expect(result.counts[0].values).toEqual({ 100: 1, 200: 1, 300: 1, 400: 1, 500: 1 });
    expect(() => validateOperatorPublication(result)).not.toThrow();
  });

  test('quarantines malformed records and prevents publication', () => {
    const input = fixture();
    const result = prepareOperatorInput({
      ...input, records: [{ ...input.records[0], record: {} }, ...input.records.slice(1)],
    });
    expect(result.rejected).toHaveLength(1);
    expect(() => validateOperatorPublication(result)).toThrow('quarantined');
  });

  test('validates corrections in direct operator input and publishes corrected content', () => {
    const input = fixture();
    const record = input.records[0];
    const correction = { clue: 'A corrected clue', answer: 'A corrected answer', evidence: 'Reference', reviewedBy: 'reviewer' };
    const updated = { ...input, records: [{ ...record, correction }, ...input.records.slice(1)] };
    const prepared = prepareOperatorInput(updated);
    expect(prepared.questions[0].question).toMatchObject({ clue: correction.clue, answer: correction.answer });
    expect(() => validateOperatorPublication(prepared)).not.toThrow();
    for (const invalid of [
      { answer: 'Answer', evidence: '', reviewedBy: 'reviewer' },
      { clue: 'Clue', evidence: 'reference', reviewedBy: '' },
      { evidence: 'reference', reviewedBy: 'reviewer' },
      { answer: ' ', evidence: 'reference', reviewedBy: 'reviewer' },
      null,
    ]) {
      expect(() => prepareOperatorInput({
        ...input, records: [{ ...record, correction: invalid }, ...input.records.slice(1)],
      })).toThrow('Correction requires');
    }
  });

  test('rejects invalid labels and a bank lacking difficulty coverage', () => {
    const input = fixture();
    expect(() => prepareOperatorInput({ ...input, records: [{ ...input.records[0], value: 123 }] }))
      .toThrow('Invalid question value');
    const result = prepareOperatorInput({ ...input, records: input.records.slice(1) });
    expect(() => validateOperatorPublication(result)).toThrow('question values');
  });

  test('requires a feasible unique 25-question board', () => {
    const input = fixture();
    const first = input.records[0];
    input.records[5] = {
      ...first, recordId: input.records[5].recordId, categoryId: input.records[5].categoryId,
      record: { QuestionId: input.records[5].recordId, Question: 'Synthetic clue 0-100', Answer: { Value: 'Synthetic answer 0-100' } },
    };
    expect(() => validateOperatorPublication(prepareOperatorInput(input))).toThrow('complete board');
  });

  test('reports and blocks possible near duplicates for review', () => {
    const input = fixture();
    input.records[0].record = {
      QuestionId: input.records[0].recordId,
      Question: 'Which famous scientist discovered this important new element?',
      Answer: { Value: 'Marie Curie' },
    };
    input.records[1].record = {
      QuestionId: input.records[1].recordId,
      Question: 'Which famous scientist discovered this important new element!',
      Answer: { Value: 'Marie Curie' },
    };
    const result = prepareOperatorInput(input);
    expect(result.nearDuplicates).toHaveLength(1);
    expect(() => validateOperatorPublication(result)).toThrow('near-duplicate');
  });

  test('CLI validates locally, writes a private report, and refuses to overwrite it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jeopardy-bank-test-'));
    const inputPath = join(directory, 'input.json');
    const reportPath = join(directory, 'report.json');
    try {
      writeFileSync(inputPath, JSON.stringify(fixture()));
      const run = () => spawnSync(process.execPath, [
        require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', 'validate', inputPath, reportPath,
      ], { encoding: 'utf8' });
      const first = run();
      expect(first.status).toBe(0);
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      expect(report.uniqueQuestions).toBe(25);
      expect(JSON.stringify(report)).not.toContain('Synthetic clue');
      expect(run().status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  test('CLI produces a reproducible sample and aggregates independent reviews', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jeopardy-evaluation-test-'));
    const inputPath = join(directory, 'input.json');
    const samplePath = join(directory, 'sample.json');
    const reviewPath = join(directory, 'review.json');
    const reportPath = join(directory, 'report.json');
    try {
      writeFileSync(inputPath, JSON.stringify(fixture()));
      const run = (...args: string[]) => spawnSync(process.execPath, [
        require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', ...args,
      ], { encoding: 'utf8' });
      expect(run('sample', inputPath, '1', samplePath).status).toBe(0);
      const sample = JSON.parse(readFileSync(samplePath, 'utf8'));
      writeFileSync(reviewPath, JSON.stringify({
        sampleDigest: sample.digest,
        items: sample.items.map((item: { key: string }) => ({
          key: item.key, reviewer: 'reviewer', accurate: true, categoryRelevant: true,
          difficultySuitable: true, narrationContext: 'unavailable', seconds: 1, cost: 0,
        })),
      }));
      expect(run('evaluate', inputPath, samplePath, reviewPath, reportPath).status).toBe(0);
      const report = JSON.parse(readFileSync(reportPath, 'utf8'));
      expect(report.count).toBe(25);
      expect(report.groups[0].accuracy.rate).toBe(1);
      expect(run('evaluate', inputPath, samplePath, reviewPath, reportPath).status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  test('CLI evaluates source-value samples and rejects unknown stratification', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jeopardy-evaluation-group-'));
    const inputPath = join(directory, 'input.json');
    const samplePath = join(directory, 'sample.json');
    const reviewPath = join(directory, 'review.json');
    const reportPath = join(directory, 'report.json');
    try {
      writeFileSync(inputPath, JSON.stringify(fixture()));
      const run = (...args: string[]) => spawnSync(process.execPath, [
        require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', ...args,
      ], { encoding: 'utf8' });
      expect(run('sample', inputPath, '1', samplePath, 'source-value').status).toBe(0);
      const sample = JSON.parse(readFileSync(samplePath, 'utf8'));
      expect(sample.stratification).toBe('source-value');
      expect(sample.items).toHaveLength(15);
      writeFileSync(reviewPath, JSON.stringify({
        sampleDigest: sample.digest,
        items: sample.items.map((item: { key: string }) => ({
          key: item.key, reviewer: 'reviewer', accurate: true, categoryRelevant: true,
          difficultySuitable: true, narrationContext: 'unavailable', seconds: 1, cost: 0,
        })),
      }));
      expect(run('evaluate', inputPath, samplePath, reviewPath, reportPath).status).toBe(0);
      expect(JSON.parse(readFileSync(reportPath, 'utf8')).count).toBe(15);
      expect(run('sample', inputPath, '1', join(directory, 'bad.json'), 'invalid').status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
