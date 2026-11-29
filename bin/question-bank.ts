import { link, open, readFile, unlink, writeFile } from 'fs/promises';
import { basename, dirname, join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { prepareOperatorInput, validateOperatorPublication } from '../lambda/question-bank/operator';
import { activateQuestionBank, stageQuestionBank } from '../lambda/question-bank/publish';
import { assembleMachineInput, assembleReviewedInput, ingestSourceEntries, IngestionRejection, parseIngestionManifest, scanSearchQaDirectory, sourceManifestDigest } from '../lambda/question-bank/ingestion';
import { createEvaluationSample, summarizeEvaluation } from '../lambda/question-bank/evaluation';
import { proposeSearchQaReviews, sampleSearchQaReviews, screenSearchQaProposals } from '../lambda/question-bank/proposals';
import { sampleSourceRecords } from '../lambda/question-bank/source-sample';
import { createMachineProposals } from '../lambda/question-bank/machine-proposals';

async function readJson(path: string): Promise<unknown> {
  const contents = await readFile(path, 'utf8');
  try {
    return JSON.parse(contents) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${path}`);
    throw error;
  }
}

async function writeIngestion(manifestPath: string, outputPath: string): Promise<{ count: number; rejected: number }> {
  const manifest = parseIngestionManifest(await readJson(manifestPath));
  const files = manifest.files.map(file => ({ ...file, path: resolve(dirname(resolve(manifestPath)), file.path) }));
  const destination = resolve(outputPath);
  const temporary = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.tmp`);
  const output = await open(temporary, 'wx', 0o600);
  let closed = false;
  try {
    let buffer = `{"version":${JSON.stringify(manifest.version)},"manifestDigest":${JSON.stringify(sourceManifestDigest(manifest))},"records":[`;
    const rejected: IngestionRejection[] = [];
    let count = 0;
    for await (const entry of ingestSourceEntries(files, manifest.clearances)) {
      if (entry.kind === 'rejected') rejected.push(entry.value);
      else {
        buffer += `${count ? ',' : ''}${JSON.stringify(entry.value)}`;
        count++;
        if (buffer.length >= 262144) {
          await output.writeFile(buffer);
          buffer = '';
        }
      }
    }
    buffer += `],"rejected":${JSON.stringify(rejected)}}\n`;
    await output.writeFile(buffer);
    await output.close();
    closed = true;
    await link(temporary, destination);
    return { count, rejected: rejected.length };
  } finally {
    try {
      if (!closed) await output.close();
    } finally {
      await unlink(temporary);
    }
  }
}

async function main(args: string[]): Promise<void> {
  const [command, inputFile, ...options] = args;
  if (command === 'sample-sources' && inputFile &&
      (options.length === 3 || options.length === 4) && options.every(option => option.trim())) {
    const [manifest, ingestion] = await Promise.all([inputFile, options[0]].map(readJson));
    const sample = sampleSourceRecords(manifest, ingestion, Number(options[1]), options[3]);
    await writeFile(options[2], JSON.stringify(sample, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Sampled ${sample.items.length} unreviewed records across three sources.`);
    return;
  }
  if (command === 'sample-searchqa' && inputFile &&
      (options.length === 3 || options.length === 4) && options.every(option => option.trim())) {
    const [manifest, ingestion] = await Promise.all([inputFile, options[0]].map(readJson));
    const draft = sampleSearchQaReviews(manifest, ingestion, Number(options[1]), options[3]);
    await writeFile(options[2], JSON.stringify(draft, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Sampled ${draft.sample.selected} of ${draft.sample.population} SearchQA categories; review is required.`);
    return;
  }
  if (command === 'propose-searchqa' && inputFile && options.length === 2 && options.every(option => option.trim())) {
    const [manifest, ingestion] = await Promise.all([inputFile, options[0]].map(readJson));
    const draft = proposeSearchQaReviews(manifest, ingestion);
    await writeFile(options[1], JSON.stringify(draft, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Proposed ${draft.assignments.length} assignments in ${draft.categories.length} categories; review is required.`);
    return;
  }
  if (command === 'screen-searchqa' && inputFile && options.length === 2 && options.every(option => option.trim())) {
    const [manifest, ingestion] = await Promise.all([inputFile, options[0]].map(readJson));
    const screened = screenSearchQaProposals(manifest, ingestion);
    await writeFile(options[1], JSON.stringify(screened, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Screened ${screened.totalCategories} categories; ${screened.categories.length} remain unreviewed.`);
    return;
  }
  if (command === 'propose-machine' && inputFile && options.length === 4 && options.every(option => option.trim())) {
    const [manifest, ingestion, sample, classifications] = await Promise.all(
      [inputFile, options[0], options[1], options[2]].map(readJson));
    const proposals = createMachineProposals(manifest, ingestion, sample, classifications);
    await writeFile(options[3], JSON.stringify(proposals, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Proposed ${proposals.assignments.length} machine-prepared assignments; quality is unverified.`);
    return;
  }
  if (command === 'sample' && inputFile && (options.length === 2 || options.length === 3) && options.every(option => option.trim())) {
    if (options[2] !== undefined && options[2] !== 'source-value' && options[2] !== 'source-category-value') {
      throw new Error('Invalid evaluation stratification');
    }
    const prepared = prepareOperatorInput(await readJson(inputFile));
    const sample = createEvaluationSample(prepared.version, prepared.questions, prepared.categories, Number(options[0]),
      undefined, options[2]);
    await writeFile(options[1], JSON.stringify(sample, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Created ${sample.items.length} stratified review items.`);
    return;
  }
  if (command === 'evaluate' && inputFile && options.length === 3 && options.every(option => option.trim())) {
    const [input, sampleValue, review] = await Promise.all([inputFile, options[0], options[1]].map(readJson));
    if (!sampleValue || typeof sampleValue !== 'object' || Array.isArray(sampleValue) ||
        !('seed' in sampleValue) || typeof sampleValue.seed !== 'string' ||
        !('perStratum' in sampleValue) || typeof sampleValue.perStratum !== 'number' ||
        !('digest' in sampleValue) || typeof sampleValue.digest !== 'string' ||
        ('stratification' in sampleValue && sampleValue.stratification !== 'source-value')) {
      throw new Error('Invalid evaluation sample');
    }
    const prepared = prepareOperatorInput(input);
    const sample = createEvaluationSample(prepared.version, prepared.questions, prepared.categories, sampleValue.perStratum,
      sampleValue.seed, 'stratification' in sampleValue ? 'source-value' : 'source-category-value');
    if (!isDeepStrictEqual(sample, sampleValue)) {
      throw new Error('Evaluation sample does not match the reviewed input');
    }
    const report = summarizeEvaluation(sample, review);
    await writeFile(options[2], JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Evaluated ${report.count} review items.`);
    return;
  }
  if (command === 'scan-searchqa' && inputFile && options.length === 2 && options.every(option => option.trim())) {
    const files = await scanSearchQaDirectory(inputFile, options[0], dirname(resolve(options[1])));
    await writeFile(options[1], JSON.stringify(files, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Indexed ${files.length} SearchQA source files.`);
    return;
  }
  if (command === 'ingest' && inputFile && options.length === 1 && options[0].trim()) {
    const result = await writeIngestion(inputFile, options[0]);
    console.log(`Ingested ${result.count} records; quarantined ${result.rejected}.`);
    return;
  }
  if (command === 'assemble' && inputFile && options.length === 3 && options.every(option => option.trim())) {
    const [manifest, ingestion, review] = await Promise.all([inputFile, options[0], options[1]].map(readJson));
    const result = assembleReviewedInput(manifest, ingestion, review);
    prepareOperatorInput(result);
    await writeFile(options[2], JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Assembled ${result.records.length} reviewed assignments.`);
    return;
  }
  if (command === 'assemble-machine' && inputFile && options.length === 3 && options.every(option => option.trim())) {
    const [manifest, ingestion, assignments] = await Promise.all([inputFile, options[0], options[1]].map(readJson));
    const result = assembleMachineInput(manifest, ingestion, assignments);
    prepareOperatorInput(result);
    await writeFile(options[2], JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`Assembled ${result.records.length} machine-prepared assignments; individual review is not claimed.`);
    return;
  }
  if (!inputFile || !['validate', 'stage', 'activate'].includes(command) ||
      (command === 'validate' && options.length !== 1) ||
      (command === 'stage' && options.length !== 1) ||
      (command === 'activate' && options.length !== 2)) {
    throw new Error('Usage: question-bank sample-sources MANIFEST INGESTED PER_SOURCE OUTPUT [SEED] | sample-searchqa MANIFEST INGESTED COUNT OUTPUT [SEED] | propose-searchqa MANIFEST INGESTED OUTPUT | screen-searchqa MANIFEST INGESTED OUTPUT | propose-machine MANIFEST INGESTED SAMPLE CLASSIFICATIONS OUTPUT | sample INPUT PER_STRATUM OUTPUT [source-category-value|source-value] | evaluate INPUT SAMPLE REVIEW REPORT | scan-searchqa DIRECTORY VERSION OUTPUT | ingest MANIFEST OUTPUT | assemble MANIFEST INGESTED REVIEW OUTPUT | assemble-machine MANIFEST INGESTED ASSIGNMENTS OUTPUT | validate INPUT REPORT | stage INPUT TABLE | activate INPUT TABLE EXPECTED_VERSION_OR_NONE');
  }
  if (options.some(option => !option.trim())) throw new Error('Arguments must not be empty');
  const prepared = prepareOperatorInput(await readJson(inputFile));
  if (command === 'validate') {
    await writeFile(options[0], JSON.stringify({
      version: prepared.version, preparation: prepared.preparation, inputCount: prepared.inputCount, assignments: prepared.questions.length,
      uniqueQuestions: new Set(prepared.questions.map(item => item.question.id)).size,
      counts: prepared.counts, rejected: prepared.rejected, nearDuplicates: prepared.nearDuplicates,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    validateOperatorPublication(prepared);
    console.log(`Validated ${prepared.questions.length} question assignments. Report written to ${options[0]}.`);
    return;
  }
  validateOperatorPublication(prepared);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  if (command === 'stage') {
    const result = await stageQuestionBank(client, options[0], prepared.version,
      prepared.clearances, prepared.categories, prepared.questions, prepared.preparation);
    console.log(`Staged ${result.itemCount} items for ${result.version}; manifest ${result.manifestHash}.`);
  } else {
    const expected = options[1] === 'NONE' ? null : options[1];
    await activateQuestionBank(client, options[0], prepared.version,
      prepared.clearances, prepared.categories, prepared.questions, expected, prepared.preparation);
    console.log(`Activated bank version ${prepared.version}.`);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error('Question bank operation failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
