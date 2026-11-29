import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { gzipSync } from 'zlib';
import { assembleMachineInput, assembleReviewedInput, ingestSourceEntries, ingestSourceFiles, parseIngestionManifest, scanSearchQaDirectory, sourceManifestDigest } from '../lambda/question-bank/ingestion';
import { prepareOperatorInput, validateOperatorPublication } from '../lambda/question-bank/operator';
import { questionFingerprint } from '../lambda/question-bank/records';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';
import { sampleSourceRecords } from '../lambda/question-bank/source-sample';
import { createMachineProposals } from '../lambda/question-bank/machine-proposals';

describe('reviewed source ingestion', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jeopardy-ingestion-'));
  const clearances = (['triviaqa', 'searchqa', 'quasar-t'] as const).map(dataset => ({
    dataset, version: 'fixture', rightsEvidence: 'synthetic fixture only', approvedBy: 'test',
  }));
  const categories = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `Category ${i}`, slug: `c${i}` }));
  const trivia: object[] = [];
  const quasar: object[] = [];
  const files: object[] = [];
  const addFile = (name: string, dataset: string, format: string, contents: Buffer | string) => {
    const path = join(directory, name);
    writeFileSync(path, contents);
    files.push({ name, path, dataset, format, version: 'fixture', sha256: createHash('sha256').update(contents).digest('hex') });
  };
  beforeAll(() => {
    for (let i = 0; i < 5; i++) {
      for (const value of QUESTION_VALUES) {
        const id = `${i}-${value}`;
        const question = `Synthetic clue ${id}`;
        const answer = `Synthetic answer ${id}`;
        if (i % 3 === 0) trivia.push({ QuestionId: id, Question: question,
          Answer: { Value: answer, Aliases: ['Good alias', 'Incorrect alias'] }, Evidence: 'private context' });
        else if (i % 3 === 1) quasar.push({ uid: id, question,
          answer: id === '1-100' ? 'caf\\u00e9' : answer, context_short: [{ content: 'private context' }] });
        else addFile(`search-${id}.json`, 'searchqa', 'searchqa-json', JSON.stringify({
          question, answer: id === '2-100' ? "A character\\'s story" : answer,
          category: 'History', value: '$200', round: 'Jeopardy', air_date: '2000-01-01',
          show_number: 1, search_results: [{ snippet: 'private context' }],
        }));
      }
    }
    addFile('trivia.json', 'triviaqa', 'triviaqa-json', JSON.stringify({ Data: trivia }));
    addFile('quasar.gz', 'quasar-t', 'quasar-t-jsonl-gz', gzipSync(quasar.map(item => JSON.stringify(item)).join('\n') + '\n'));
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  test('assembles auditable machine assignments without claiming human review or approving source aliases', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    const ingestion = { version: manifest.version, manifestDigest: sourceManifestDigest(manifest),
      ...await ingestSourceFiles(manifest.files, clearances) };
    const record = ingestion.records.find(item => item.dataset === 'triviaqa')!;
    const entry = { dataset: record.dataset, version: record.version, recordId: record.recordId,
      fingerprint: record.fingerprint, recordDigest: record.recordDigest,
      categoryId: 'c0', value: 100, preparedBy: 'format-screen-v1', approvedAliases: [] };
    const prepared = assembleMachineInput(manifest, ingestion, { categories, assignments: [entry] });
    expect(prepared.preparation).toBe('machine');
    expect(prepared.records[0]).toMatchObject({ preparedBy: 'format-screen-v1', record: record.record });
    expect(prepared.records[0]).not.toHaveProperty('reviewedBy');
    expect(prepareOperatorInput(prepared).questions[0].question.aliases).toEqual([]);
    for (const extra of [
      { reviewedBy: 'person' }, { approvedAliases: ['Good alias'] },
      { correction: { answer: 'changed', evidence: 'source', reviewedBy: 'person' } },
      { reviewedAliases: [] },
    ]) {
      expect(() => assembleMachineInput(manifest, ingestion, {
        categories, assignments: [{ ...entry, ...extra }],
      })).toThrow('Invalid reviewed assignment');
    }
    expect(() => assembleMachineInput(manifest, ingestion, {
      categories, assignments: [{ ...entry, fingerprint: '0'.repeat(64) }],
    })).toThrow('does not match');
  });

  test('constructs deterministic model-ranked proposals tied to the source sample', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    const ingestion = { version: manifest.version, manifestDigest: sourceManifestDigest(manifest),
      ...await ingestSourceFiles(manifest.files, clearances) };
    const sample = sampleSourceRecords(manifest, ingestion, 10, 'a'.repeat(64));
    const labels = {
      sampleDigest: sample.digest, model: 'test-model', modelDigest: 'b'.repeat(64),
      categoryVerifier: { model: 'embedding-test', modelDigest: 'c'.repeat(64) },
      items: sample.items.filter(item => item.dataset !== 'searchqa').map((item, index) => ({
        dataset: item.dataset, recordId: item.recordId, fingerprint: item.fingerprint, recordDigest: item.recordDigest,
        classification: { category: 'History', difficulty: index % 5 + 1, selfContained: true, answerUsable: true },
        categoryCheck: 'History', categoryMargin: 0.1,
      })),
    };
    const result = createMachineProposals(manifest, ingestion, sample, labels);
    expect(result.preparation.categoryStats).toEqual([
      { category: 'History', accepted: 20, values: { 100: 4, 200: 4, 300: 4, 400: 4, 500: 4 } },
    ]);
    expect(result.assignments).toHaveLength(20);
    expect(assembleMachineInput(manifest, ingestion, result).records).toHaveLength(20);
    expect(createMachineProposals(manifest, ingestion, sample, labels)).toEqual(result);
    const disagreed = createMachineProposals(manifest, ingestion, sample, {
      ...labels, items: [{ ...labels.items[0], categoryCheck: 'Geography' }, ...labels.items.slice(1)],
    });
    expect(disagreed.assignments).toHaveLength(19);
    expect(disagreed.preparation.excluded).toBe(1);
    const weak = createMachineProposals(manifest, ingestion, sample, {
      ...labels, items: [{ ...labels.items[0], categoryMargin: 0.049 }, ...labels.items.slice(1)],
    });
    expect(weak.assignments).toHaveLength(19);
    expect(weak.preparation.minCategoryMargin).toBe(0.05);
    expect(() => createMachineProposals(manifest, ingestion, sample, {
      ...labels, items: [{ ...labels.items[0], categoryMargin: NaN }, ...labels.items.slice(1)],
    })).toThrow('Invalid machine labels');
    expect(() => createMachineProposals(manifest, ingestion, sample, {
      ...labels, items: labels.items.slice(1),
    })).toThrow('incomplete');
    expect(() => createMachineProposals(manifest, ingestion, sample, {
      ...labels, items: [{ ...labels.items[0], fingerprint: '0'.repeat(64) }, ...labels.items.slice(1)],
    })).toThrow('does not match');
    expect(() => createMachineProposals(manifest, ingestion, { ...sample, items: [] }, labels))
      .toThrow('does not match ingestion');
  });

  test('extracts all three sources without context and assembles explicitly reviewed labels', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    const ingestion = { version: manifest.version, manifestDigest: sourceManifestDigest(manifest),
      ...await ingestSourceFiles(manifest.files, clearances) };
    expect(ingestion.records).toHaveLength(25);
    expect(ingestion.rejected).toEqual([]);
    expect(JSON.stringify(ingestion)).not.toContain('private context');
    const assignments = ingestion.records.map(record => {
      const id = record.dataset === 'searchqa' ? record.recordId.replace('search-', '').replace('.json', '') : record.recordId;
      const [category, value] = id.split('-').map(Number);
      return { dataset: record.dataset, version: record.version, recordId: record.recordId,
        fingerprint: record.fingerprint, recordDigest: record.recordDigest, categoryId: `c${category}`, value, reviewedBy: 'test reviewer',
        ...(record.dataset === 'triviaqa' ? { approvedAliases: ['Good alias'] } : {}) };
    });
    const reviewed = assembleReviewedInput(manifest, ingestion, { categories, assignments });
    expect(reviewed.records[0]).toMatchObject({ reviewedBy: 'test reviewer' });
    const prepared = prepareOperatorInput(reviewed);
    expect(prepared.questions).toHaveLength(25);
    const searchRecord = ingestion.records.find(item => item.recordId === 'search-2-100.json')!;
    expect(searchRecord.record).toMatchObject({ answer: "A character\\'s story" });
    expect(prepared.questions.find(item => item.question.sources[0].recordId === searchRecord.recordId)?.question.answer)
      .toBe("A character's story");
    const aliasAssignment = assignments.find(item => item.recordId === searchRecord.recordId)!;
    const withAlias = assembleReviewedInput(manifest, ingestion, { categories, assignments: [{
      ...aliasAssignment, reviewedAliases: [{ answer: 'Character', evidence: 'Fixture reference', reviewedBy: 'reviewer' }],
    }] });
    expect(withAlias.records[0].reviewedAliases).toEqual([
      { answer: 'Character', evidence: 'Fixture reference', reviewedBy: 'reviewer' },
    ]);
    const aliasPrepared = prepareOperatorInput(withAlias);
    expect(aliasPrepared.questions[0].question.aliases).toEqual(['Character']);
    expect(JSON.stringify(aliasPrepared.questions)).not.toContain('Fixture reference');
    expect(JSON.stringify(aliasPrepared.questions)).not.toContain('reviewer');
    expect(() => assembleReviewedInput(manifest, ingestion, { categories, assignments: [{
      ...aliasAssignment, reviewedAliases: [{ answer: 'Character', evidence: '', reviewedBy: 'reviewer' }],
    }] })).toThrow('evidence');
    const correction = { clue: 'A corrected clue', answer: 'A corrected answer',
      evidence: 'Independent fixture reference', reviewedBy: 'correction reviewer' };
    const corrected = assembleReviewedInput(manifest, ingestion, { categories, assignments: [{
      ...aliasAssignment, correction,
    }] });
    expect(corrected.records[0].record).toEqual(searchRecord.record);
    expect(corrected.records[0].fingerprint).toBe(searchRecord.fingerprint);
    expect(corrected.records[0].recordDigest).toBe(searchRecord.recordDigest);
    expect(corrected.records[0].correction).toEqual(correction);
    const correctedQuestion = prepareOperatorInput(corrected).questions[0].question;
    expect(correctedQuestion).toMatchObject({
      clue: correction.clue, answer: correction.answer, aliases: [],
      sources: [expect.objectContaining({ dataset: 'searchqa', recordId: searchRecord.recordId })],
    });
    expect(correctedQuestion.id).toBe(questionFingerprint(correction.clue, correction.answer));
    expect(correctedQuestion.id).not.toBe(searchRecord.fingerprint);
    expect(JSON.stringify(correctedQuestion)).not.toContain('Independent fixture reference');
    expect(() => assembleReviewedInput(manifest, ingestion, { categories, assignments: [{
      ...aliasAssignment, correction: { ...correction, evidence: '' },
    }] })).toThrow('evidence');
    expect(() => assembleReviewedInput(manifest, ingestion, { categories, assignments: [{
      ...aliasAssignment, answer: correction.answer, correction,
    }] })).toThrow('preview does not match');
    const staleFingerprint = questionFingerprint('Synthetic clue 2-100', "A character\\'s story");
    const staleRecords = ingestion.records.map(item => item === searchRecord ? { ...item, fingerprint: staleFingerprint } : item);
    const staleAssignments = assignments.map(item => item.recordId === searchRecord.recordId
      ? { ...item, fingerprint: staleFingerprint } : item);
    expect(() => assembleReviewedInput(manifest, { ...ingestion, records: staleRecords }, {
      categories, assignments: staleAssignments,
    })).toThrow('Reviewed source record has changed');
    const quasarRecord = ingestion.records.find(item => item.dataset === 'quasar-t' && item.recordId === '1-100')!;
    expect(quasarRecord.record).toMatchObject({ answer: 'caf\\u00e9' });
    expect(prepared.questions.find(item => item.question.sources[0].recordId === quasarRecord.recordId)?.question.answer)
      .toBe('café');
    const oldQuasarId = questionFingerprint('Synthetic clue 1-100', 'caf\\u00e9');
    const oldQuasarRecords = ingestion.records.map(item => item === quasarRecord ? { ...item, fingerprint: oldQuasarId } : item);
    const oldQuasarAssignments = assignments.map(item => item.dataset === 'quasar-t' && item.recordId === quasarRecord.recordId
      ? { ...item, fingerprint: oldQuasarId } : item);
    expect(() => assembleReviewedInput(manifest, { ...ingestion, records: oldQuasarRecords }, {
      categories, assignments: oldQuasarAssignments,
    })).toThrow('Reviewed source record has changed');
    expect(prepared.questions.find(item => item.question.sources[0].dataset === 'triviaqa')?.question.aliases).toEqual(['Good alias']);
    const triviaAssignment = assignments.find(item => item.dataset === 'triviaqa')!;
    expect(() => assembleReviewedInput(manifest, ingestion, {
      categories, assignments: [{ ...triviaAssignment, approvedAliases: undefined }],
    })).toThrow('explicit review');
    expect(() => assembleReviewedInput(manifest, ingestion, {
      categories, assignments: [{ ...triviaAssignment, approvedAliases: ['invented'] }],
    })).toThrow('distinct source aliases');
    expect(() => validateOperatorPublication(prepared)).not.toThrow();
    const altered = { ...ingestion, records: ingestion.records.map((item, index) =>
      index === 0 ? { ...item, record: {} } : item) };
    expect(() => assembleReviewedInput(manifest, altered, { categories, assignments })).toThrow('changed');
    expect(() => assembleReviewedInput(manifest, ingestion, {
      categories, assignments: [{ ...assignments[0], fingerprint: '0'.repeat(64) }],
    })).toThrow('does not match');
  });

  test('rejects invalid checksums and mismatched versions without producing records', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    await expect(ingestSourceFiles([{ ...manifest.files[0], sha256: '0'.repeat(64) }], clearances))
      .rejects.toThrow('Checksum mismatch');
    expect(() => parseIngestionManifest({ version: 'bank-1', clearances,
      files: [{ ...manifest.files[0], version: 'uncleared' }] })).toThrow('clearance');
  });

  test('samples source records before classification without implying approval', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    const ingestion = { version: manifest.version, manifestDigest: sourceManifestDigest(manifest),
      ...await ingestSourceFiles(manifest.files, clearances) };
    const seed = 'c'.repeat(64);
    const sample = sampleSourceRecords(manifest, ingestion, 2, seed);
    expect(sample).toEqual(sampleSourceRecords(manifest, ingestion, 2, seed));
    expect(sample.populations.map(item => item.count)).toEqual([10, 5, 10]);
    expect(sample.items).toHaveLength(6);
    expect(sample.items.every(item => !('reviewedBy' in item))).toBe(true);
    expect(sample.items.filter(item => item.dataset === 'triviaqa')[0].sourceAliases)
      .toEqual(['Good alias', 'Incorrect alias']);
    expect(JSON.stringify(sample)).not.toContain('private context');
    expect(() => sampleSourceRecords(manifest, { ...ingestion, records: [
      ...ingestion.records, ingestion.records[0],
    ] }, 2, seed)).toThrow('Duplicate');
    expect(() => sampleSourceRecords(manifest, { ...ingestion, records: [
      { ...ingestion.records[0], recordDigest: 'a'.repeat(64) }, ...ingestion.records.slice(1),
    ] }, 2, seed)).toThrow('Invalid ingested');
    expect(() => sampleSourceRecords(manifest, { ...ingestion, records: [
      { ...ingestion.records[0], fingerprint: 'a'.repeat(64) }, ...ingestion.records.slice(1),
    ] }, 2, seed)).toThrow('changed');
    expect(() => sampleSourceRecords(manifest, { ...ingestion,
      records: ingestion.records.filter(item => item.dataset !== 'quasar-t') }, 2, seed)).toThrow('Every source');
    expect(() => sampleSourceRecords(manifest, ingestion, 0, seed)).toThrow('settings');
  });

  test('detects source changes after an entry has been read', async () => {
    const path = join(directory, 'changed-after-read.json');
    const content = JSON.stringify({ question: 'Clue', answer: 'Answer', category: 'History',
      value: '$100', round: 'Jeopardy!', air_date: '2000-01-01', show_number: 1 });
    writeFileSync(path, content);
    const file = { dataset: 'searchqa' as const, version: 'fixture', name: 'changed.json', path,
      format: 'searchqa-json' as const, sha256: createHash('sha256').update(content).digest('hex') };
    const iterator = ingestSourceEntries([file], clearances);
    expect((await iterator.next()).value).toMatchObject({ kind: 'record' });
    writeFileSync(path, `${content} `);
    await expect(iterator.next()).rejects.toThrow('Source changed during ingestion');
  });

  test('indexes SearchQA file trees with stable names and refuses symlinks', async () => {
    const root = join(directory, 'search-scan');
    mkdirSync(join(root, 'nested'), { recursive: true });
    writeFileSync(join(root, 'nested', 'one.json'), '{"question":"example"}');
    writeFileSync(join(root, 'ignore.txt'), 'ignored');
    const scanned = await scanSearchQaDirectory(root, 'fixture', directory);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]).toMatchObject({
      name: 'nested/one.json', path: 'search-scan/nested/one.json', dataset: 'searchqa', format: 'searchqa-json',
    });
    expect(scanned[0].sha256).toBe(createHash('sha256').update('{"question":"example"}').digest('hex'));
    symlinkSync(join(root, 'nested'), join(root, 'link'));
    await expect(scanSearchQaDirectory(root, 'fixture', directory)).rejects.toThrow('symbolic links');
  });

  test('quarantines bad records without retaining their content', async () => {
    const content = JSON.stringify({ Data: [{ QuestionId: 'bad', Question: 'sensitive text', Answer: {} }] });
    const path = join(directory, 'bad.json');
    writeFileSync(path, content);
    const file = { dataset: 'triviaqa' as const, version: 'fixture', name: 'bad.json', path,
      format: 'triviaqa-json' as const, sha256: createHash('sha256').update(content).digest('hex') };
    const result = await ingestSourceFiles([file], clearances);
    expect(result.records).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(JSON.stringify(result.rejected)).not.toContain('sensitive text');
  });

  test('CLI writes a private artifact and refuses overwrite', () => {
    const manifestPath = join(directory, 'manifest.json');
    const outputPath = join(directory, 'ingested.json');
    writeFileSync(manifestPath, JSON.stringify({ version: 'bank-1', clearances, files }));
    const run = () => spawnSync(process.execPath, [
      require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', 'ingest', manifestPath, outputPath,
    ], { encoding: 'utf8' });
    expect(run().status).toBe(0);
    expect(JSON.parse(readFileSync(outputPath, 'utf8')).records).toHaveLength(25);
    expect(statSync(outputPath).mode & 0o777).toBe(0o600);
    expect(run().status).not.toBe(0);
  }, 30000);

  test('CLI writes a private reproducible source sample and refuses overwrite', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    const manifestPath = join(directory, 'source-sample-manifest.json');
    const ingestionPath = join(directory, 'source-sample-ingestion.json');
    const first = join(directory, 'source-sample-first.json');
    const second = join(directory, 'source-sample-second.json');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(ingestionPath, JSON.stringify({ version: manifest.version, manifestDigest: sourceManifestDigest(manifest),
      ...await ingestSourceFiles(manifest.files, clearances) }));
    const run = (output: string) => spawnSync(process.execPath, [
      require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', 'sample-sources',
      manifestPath, ingestionPath, '2', output, 'c'.repeat(64),
    ], { encoding: 'utf8' });
    expect(run(first).status).toBe(0);
    expect(run(second).status).toBe(0);
    expect(readFileSync(first, 'utf8')).toBe(readFileSync(second, 'utf8'));
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(run(first).status).not.toBe(0);
  }, 30000);

  test('streamed CLI output matches ingestion and does not publish on late checksum failure', async () => {
    const manifest = parseIngestionManifest({ version: 'bank-1', clearances, files });
    const manifestPath = join(directory, 'stream-manifest.json');
    const outputPath = join(directory, 'stream-output.json');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const run = (input: string, output: string) => spawnSync(process.execPath, [
      require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', 'ingest', input, output,
    ], { encoding: 'utf8' });
    expect(run(manifestPath, outputPath).status).toBe(0);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual({
      version: manifest.version, manifestDigest: sourceManifestDigest(manifest),
      ...await ingestSourceFiles(manifest.files, clearances),
    });
    const badPath = join(directory, 'stream-bad-manifest.json');
    const failedOutput = join(directory, 'stream-failed.json');
    writeFileSync(badPath, JSON.stringify({ ...manifest, files: manifest.files.map((file, index) =>
      index === manifest.files.length - 1 ? { ...file, sha256: '0'.repeat(64) } : file) }));
    const failure = run(badPath, failedOutput);
    expect(failure.status).not.toBe(0);
    expect(failure.stderr).toContain('Checksum mismatch');
    expect(readdirSync(directory).filter(name => name === 'stream-failed.json' || name.startsWith('.stream-failed.json.'))).toEqual([]);
  }, 30000);

  test('CLI assembles a reviewed artifact and validates its publication shape', () => {
    const manifestPath = join(directory, 'assemble-manifest.json');
    const ingestedPath = join(directory, 'assemble-ingested.json');
    const reviewPath = join(directory, 'review.json');
    const outputPath = join(directory, 'reviewed.json');
    const reportPath = join(directory, 'report.json');
    writeFileSync(manifestPath, JSON.stringify({ version: 'bank-1', clearances, files }));
    const run = (...args: string[]) => spawnSync(process.execPath, [
      require.resolve('ts-node/dist/bin.js'), 'bin/question-bank.ts', ...args,
    ], { encoding: 'utf8' });
    expect(run('ingest', manifestPath, ingestedPath).status).toBe(0);
    const ingested = JSON.parse(readFileSync(ingestedPath, 'utf8'));
    const assignments = ingested.records.map((record: { dataset: string; version: string; recordId: string;
      fingerprint: string; recordDigest: string }) => {
      const id = record.dataset === 'searchqa' ? record.recordId.replace('search-', '').replace('.json', '') : record.recordId;
      const [category, value] = id.split('-').map(Number);
      return { dataset: record.dataset, version: record.version, recordId: record.recordId,
        fingerprint: record.fingerprint, recordDigest: record.recordDigest, categoryId: `c${category}`, value, reviewedBy: 'test',
        ...(record.dataset === 'triviaqa' ? { approvedAliases: ['Good alias'] } : {}) };
    });
    writeFileSync(reviewPath, JSON.stringify({ categories, assignments }));
    expect(run('assemble', manifestPath, ingestedPath, reviewPath, outputPath).status).toBe(0);
    expect(run('validate', outputPath, reportPath).status).toBe(0);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).uniqueQuestions).toBe(25);
  }, 30000);
});
