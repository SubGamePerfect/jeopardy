import { createHash, randomBytes } from 'crypto';
import { parseIngestionManifest, sourceManifestDigest } from './ingestion';
import { Dataset, QuestionRecord } from './records';
import { parseTriviaQaRecord } from './triviaqa';
import { parseSearchQaRecord } from './searchqa';
import { parseQuasarTRecord } from './quasar';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function sampleSourceRecords(
  manifestValue: unknown, ingestionValue: unknown, perSource: number,
  seed: string = randomBytes(32).toString('hex'),
) {
  if (!Number.isSafeInteger(perSource) || perSource < 1 || perSource > 1000 || !/^[a-f0-9]{64}$/.test(seed)) {
    throw new Error('Invalid source sample settings');
  }
  const manifest = parseIngestionManifest(manifestValue);
  if (!object(ingestionValue) || ingestionValue.version !== manifest.version ||
      ingestionValue.manifestDigest !== sourceManifestDigest(manifest) ||
      !Array.isArray(ingestionValue.records) || !Array.isArray(ingestionValue.rejected)) {
    throw new Error('Invalid ingestion result');
  }
  const datasets: Dataset[] = ['triviaqa', 'searchqa', 'quasar-t'];
  const versions = new Map(manifest.clearances.map(clearance => [clearance.dataset, clearance.version]));
  const searchNames = new Set(manifest.files.filter(file => file.dataset === 'searchqa')
    .map(file => JSON.stringify([file.version, file.name])));
  type SampleItem = { dataset: Dataset; version: string; recordId: string; fingerprint: string; recordDigest: string;
    clue: string; answer: string; sourceAliases: string[] };
  const groups = new Map<Dataset, { population: number; items: { rank: string; item: SampleItem }[] }>(
    datasets.map(dataset => [dataset, { population: 0, items: [] }]),
  );
  const seen = new Set<string>();
  const population = createHash('sha256');
  for (const entry of ingestionValue.records) {
    if (!object(entry) || (entry.dataset !== 'triviaqa' && entry.dataset !== 'searchqa' && entry.dataset !== 'quasar-t') ||
        typeof entry.version !== 'string' || typeof entry.recordId !== 'string' ||
        typeof entry.fingerprint !== 'string' || typeof entry.recordDigest !== 'string' ||
        versions.get(entry.dataset) !== entry.version ||
        (entry.dataset === 'searchqa' && !searchNames.has(JSON.stringify([entry.version, entry.recordId]))) ||
        digest(entry.record) !== entry.recordDigest) throw new Error('Invalid ingested source record');
    const identity = JSON.stringify([entry.dataset, entry.version, entry.recordId]);
    if (seen.has(identity)) throw new Error('Duplicate ingested source record');
    seen.add(identity);
    let question: QuestionRecord;
    if (entry.dataset === 'triviaqa') question = parseTriviaQaRecord(entry.record, entry.version);
    else if (entry.dataset === 'searchqa') question = parseSearchQaRecord(entry.record, entry.version, entry.recordId).question;
    else question = parseQuasarTRecord(entry.record, entry.version);
    if (question.id !== entry.fingerprint || question.sources[0].recordId !== entry.recordId) {
      throw new Error('Ingested source record changed');
    }
    population.update(`${JSON.stringify([identity, entry.fingerprint, entry.recordDigest])}\n`);
    const group = groups.get(entry.dataset)!;
    group.population++;
    const item: SampleItem = { dataset: entry.dataset, version: entry.version, recordId: entry.recordId,
      fingerprint: entry.fingerprint, recordDigest: entry.recordDigest, clue: question.clue, answer: question.answer,
      sourceAliases: question.aliases };
    const rank = digest([seed, identity]);
    const last = group.items[group.items.length - 1];
    if (group.items.length < perSource || rank < last.rank ||
        (rank === last.rank && item.recordId.localeCompare(last.item.recordId) < 0)) {
      group.items.push({ rank, item });
      group.items.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.item.recordId.localeCompare(b.item.recordId)));
      if (group.items.length > perSource) group.items.pop();
    }
  }
  if (datasets.some(dataset => groups.get(dataset)!.population === 0)) throw new Error('Every source needs ingested records');
  const body = {
    version: 1, bankVersion: manifest.version, manifestDigest: sourceManifestDigest(manifest), seed, perSource,
    populationDigest: population.digest('hex'),
    populations: datasets.map(dataset => ({ dataset, count: groups.get(dataset)!.population,
      sampled: groups.get(dataset)!.items.length })),
    items: datasets.flatMap(dataset => groups.get(dataset)!.items.map(({ item }) => item)),
  };
  return { ...body, digest: digest(body) };
}
