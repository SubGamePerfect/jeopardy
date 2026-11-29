import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { assembleReviewedInput, sourceManifestDigest } from '../lambda/question-bank/ingestion';
import { proposeSearchQaReviews, sampleSearchQaReviews, screenSearchQaProposals } from '../lambda/question-bank/proposals';
import { parseSearchQaRecord } from '../lambda/question-bank/searchqa';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clearances = (['triviaqa', 'searchqa', 'quasar-t'] as const).map(dataset => ({
  dataset, version: 'v1', rightsEvidence: 'test only', approvedBy: 'test',
}));

function fixture() {
  const records = [100, 200, 300, 400, 500].map((value, index) => {
    const record = {
      category: 'History', air_date: '2000-01-01', round: 'Jeopardy!', show_number: '123',
      value: `$${value}`, question: `Clue ${index}`, answer: `Answer ${index}`,
    };
    const recordId = `search-${index}.json`;
    return { dataset: 'searchqa', version: 'v1', recordId, record,
      recordDigest: hash(record), fingerprint: parseSearchQaRecord(record, 'v1', recordId).question.id };
  });
  const manifest = { version: 'bank', clearances, files: records.map(item => ({
    dataset: 'searchqa' as const, version: 'v1', name: item.recordId, path: item.recordId,
    format: 'searchqa-json' as const, sha256: 'a'.repeat(64),
  })) };
  return { manifest, ingestion: { version: 'bank', manifestDigest: sourceManifestDigest(manifest), records, rejected: [] } };
}

describe('SearchQA review proposals', () => {
  test('screens whole categories while preserving unreviewed status and flags', () => {
    const { manifest, ingestion } = fixture();
    const clean = screenSearchQaProposals(manifest, ingestion);
    expect(clean.categories).toHaveLength(1);
    expect(clean.assignments).toHaveLength(5);
    expect(clean.assignments.every(item => item.reviewedBy === '')).toBe(true);
    const first = ingestion.records[0];
    const record = { ...first.record, question: 'This person, seen here, was a leader' };
    const changed = { ...first, record, recordDigest: hash(record),
      fingerprint: parseSearchQaRecord(record, 'v1', first.recordId).question.id };
    const screened = screenSearchQaProposals(manifest, { ...ingestion, records: [changed, ...ingestion.records.slice(1)] });
    expect(screened.flags).toEqual([expect.objectContaining({ recordId: first.recordId, reasons: ['external-media'] })]);
    expect(screened.categories).toHaveLength(0);
    expect(screened.assignments).toHaveLength(0);
  });

  test('proposes canonical source-value ranks without asserting review', () => {
    const { manifest, ingestion } = fixture();
    const draft = proposeSearchQaReviews(manifest, ingestion);
    expect(draft.categories).toHaveLength(1);
    expect(draft.assignments.map(item => item.value)).toEqual([100, 200, 300, 400, 500]);
    expect(draft.assignments.every(item => item.reviewedBy === '')).toBe(true);
    expect(() => assembleReviewedInput(manifest, ingestion, draft)).toThrow('Invalid reviewed assignment');
    const reviewed = { ...draft, assignments: draft.assignments.map(item => ({ ...item, reviewedBy: 'reviewer' })) };
    expect(assembleReviewedInput(manifest, ingestion, reviewed).records).toHaveLength(5);
    expect(() => assembleReviewedInput(manifest, ingestion, {
      ...reviewed, assignments: [{ ...reviewed.assignments[0], answer: 'changed' }],
    })).toThrow('preview does not match');
  });

  test('handles double-round values with thousands and rejects nonstandard groups', () => {
    const { manifest, ingestion } = fixture();
    const update = (values: string[]) => ingestion.records.map((item, index) => {
      const record = { ...item.record, round: 'Double Jeopardy!', value: values[index] };
      return { ...item, record, recordDigest: hash(record) };
    });
    const normal = update(['$400', '$800', '$1200', '$1,600', '$2,000']);
    expect(proposeSearchQaReviews(manifest, { ...ingestion, records: normal }).assignments).toHaveLength(5);
    const wager = update(['$400', '$800', '$1200', '$1,600', '$2,400']);
    expect(proposeSearchQaReviews(manifest, { ...ingestion, records: wager }).assignments).toHaveLength(0);
    expect(proposeSearchQaReviews(manifest, { ...ingestion, records: normal.slice(0, 4) }).assignments).toHaveLength(0);
  });

  test('rejects altered, duplicated, and unmanifested records', () => {
    const { manifest, ingestion } = fixture();
    const changed = ingestion.records.map((item, index) => index ? item : { ...item, record: {} });
    expect(() => proposeSearchQaReviews(manifest, { ...ingestion, records: changed })).toThrow('Invalid ingested');
    expect(() => proposeSearchQaReviews(manifest, { ...ingestion, records: [...ingestion.records, ingestion.records[0]] }))
      .toThrow('Duplicate');
    expect(() => proposeSearchQaReviews(manifest, { ...ingestion,
      records: [{ ...ingestion.records[0], recordId: 'unknown' }] })).toThrow('Invalid ingested');
  });

  test('samples complete categories reproducibly without approving them', () => {
    const { manifest, ingestion } = fixture();
    const second = ingestion.records.map((item, index) => {
      const record = { ...item.record, category: 'Science', question: `Other clue ${index}`, answer: `Other answer ${index}` };
      const recordId = `other-${index}.json`;
      return { ...item, record, recordId, recordDigest: hash(record),
        fingerprint: parseSearchQaRecord(record, 'v1', recordId).question.id };
    });
    const combined = { ...ingestion, records: [...ingestion.records, ...second] };
    const files = second.map(item => ({ ...manifest.files[0], name: item.recordId, path: item.recordId }));
    const allManifest = { ...manifest, files: [...manifest.files, ...files] };
    combined.manifestDigest = sourceManifestDigest(allManifest);
    const seed = 'a'.repeat(64);
    const sample = sampleSearchQaReviews(allManifest, combined, 1, seed);
    const shuffled = sampleSearchQaReviews(allManifest, { ...combined, records: [...combined.records].reverse() }, 1, seed);
    expect(shuffled).toEqual(sample);
    expect(sample.sample).toMatchObject({ seed, population: 2, selected: 1 });
    expect(sample.categories).toHaveLength(1);
    expect(sample.assignments).toHaveLength(5);
    expect(sample.assignments.every(item => item.reviewedBy === '' && item.categoryId === sample.categories[0].id)).toBe(true);
    expect(() => assembleReviewedInput(allManifest, combined, sample)).toThrow('Invalid reviewed assignment');
    expect(() => sampleSearchQaReviews(allManifest, combined, 3, seed)).toThrow('exceeds');
    expect(() => sampleSearchQaReviews(allManifest, combined, 0, seed)).toThrow('settings');
    expect(() => sampleSearchQaReviews(allManifest, combined, 1, 'invalid')).toThrow('settings');
  });

  test('CLI writes a private reproducible sample and refuses overwrite', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jeopardy-sample-'));
    try {
      const { manifest, ingestion } = fixture();
      const manifestPath = join(directory, 'manifest.json');
      const ingestionPath = join(directory, 'ingestion.json');
      const first = join(directory, 'first.json');
      const second = join(directory, 'second.json');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      writeFileSync(ingestionPath, JSON.stringify(ingestion));
      const run = (output: string) => spawnSync(process.execPath, [
        require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', 'sample-searchqa',
        manifestPath, ingestionPath, '1', output, 'b'.repeat(64),
      ], { encoding: 'utf8' });
      expect(run(first).status).toBe(0);
      expect(run(second).status).toBe(0);
      expect(readFileSync(first, 'utf8')).toBe(readFileSync(second, 'utf8'));
      expect(statSync(first).mode & 0o777).toBe(0o600);
      expect(run(first).status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  test('screen CLI writes private unapproved proposals and refuses overwrite', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jeopardy-screen-'));
    try {
      const { manifest, ingestion } = fixture();
      const manifestPath = join(directory, 'manifest.json');
      const ingestionPath = join(directory, 'ingestion.json');
      const output = join(directory, 'screen.json');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      writeFileSync(ingestionPath, JSON.stringify(ingestion));
      const run = () => spawnSync(process.execPath, [
        require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', 'screen-searchqa',
        manifestPath, ingestionPath, output,
      ], { encoding: 'utf8' });
      expect(run().status).toBe(0);
      const result = JSON.parse(readFileSync(output, 'utf8'));
      expect(result.method).toBe('searchqa-format-screen-v8');
      expect(result.assignments).toHaveLength(5);
      expect(result.assignments.every((item: { reviewedBy: string }) => item.reviewedBy === '')).toBe(true);
      expect(statSync(output).mode & 0o777).toBe(0o600);
      expect(run().status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
