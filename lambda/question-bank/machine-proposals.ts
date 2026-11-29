import { createHash } from 'crypto';
import { formatFlags } from './format-screen';
import { screenSearchQaProposals } from './proposals';
import { sampleSourceRecords } from './source-sample';
import { QUESTION_VALUES } from './selection';

const LABELS = ['History', 'Geography', 'Science and Nature', 'Arts and Literature',
  'Entertainment', 'Sports and Games'] as const;
type Label = typeof LABELS[number];
const MIN_CATEGORY_MARGIN = 0.05;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function createMachineProposals(
  manifest: unknown, ingestion: unknown, sampleValue: unknown, classification: unknown,
) {
  if (!object(sampleValue) || typeof sampleValue.perSource !== 'number' || typeof sampleValue.seed !== 'string') {
    throw new Error('Invalid machine preparation sample');
  }
  const sample = sampleSourceRecords(manifest, ingestion, sampleValue.perSource, sampleValue.seed);
  if (hash(sample) !== hash(sampleValue)) throw new Error('Machine sample does not match ingestion');
  if (!object(classification) || classification.sampleDigest !== sample.digest ||
      typeof classification.model !== 'string' || !classification.model.trim() ||
      typeof classification.modelDigest !== 'string' || !/^[a-f0-9]{64}$/.test(classification.modelDigest) ||
      !object(classification.categoryVerifier) || typeof classification.categoryVerifier.model !== 'string' ||
      !classification.categoryVerifier.model.trim() || typeof classification.categoryVerifier.modelDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(classification.categoryVerifier.modelDigest) ||
      !Array.isArray(classification.items)) throw new Error('Invalid machine classifications');
  const eligible = sample.items.filter(item => item.dataset !== 'searchqa');
  const expected = new Map(eligible.map(item => [JSON.stringify([item.dataset, item.recordId]), item]));
  const seen = new Set<string>();
  const groups = new Map<Label, { item: typeof eligible[number]; difficulty: number }[]>();
  const method = `local-model:${classification.model}:${classification.modelDigest}`;
  let excluded = 0;
  for (const result of classification.items) {
    if (!object(result) || typeof result.dataset !== 'string' || typeof result.recordId !== 'string' ||
        !object(result.classification)) throw new Error('Invalid machine classification');
    const key = JSON.stringify([result.dataset, result.recordId]);
    const item = expected.get(key);
    if (!item || seen.has(key) || result.fingerprint !== item.fingerprint || result.recordDigest !== item.recordDigest) {
      throw new Error('Machine classification does not match sample');
    }
    seen.add(key);
    const label = result.classification.category;
    const difficulty = result.classification.difficulty;
    const selfContained = result.classification.selfContained;
    const answerUsable = result.classification.answerUsable;
    if (typeof label !== 'string' || (![...LABELS, 'Other'].some(value => value === label)) ||
        typeof result.categoryCheck !== 'string' || !LABELS.some(value => value === result.categoryCheck) ||
        typeof result.categoryMargin !== 'number' || !Number.isFinite(result.categoryMargin) ||
        result.categoryMargin < 0 || result.categoryMargin > 2 ||
        (difficulty !== null && (!Number.isInteger(difficulty) || Number(difficulty) < 1 || Number(difficulty) > 5)) ||
        typeof selfContained !== 'boolean' || typeof answerUsable !== 'boolean') {
      throw new Error('Invalid machine labels');
    }
    if (label === 'Other' || label !== result.categoryCheck || result.categoryMargin < MIN_CATEGORY_MARGIN ||
        difficulty === null || !selfContained || !answerUsable ||
        formatFlags(item.clue, item.answer).length) {
      excluded++;
      continue;
    }
    const category = LABELS.find(value => value === label);
    if (!category || typeof difficulty !== 'number') throw new Error('Invalid machine labels');
    const group = groups.get(category) ?? [];
    group.push({ item, difficulty });
    groups.set(category, group);
  }
  if (seen.size !== expected.size) throw new Error('Machine classifications are incomplete');

  const search = screenSearchQaProposals(manifest, ingestion);
  const categories = [...search.categories];
  const identities = new Set(search.assignments.map(item => item.fingerprint));
  const assignments: {
    dataset: string; version: string; recordId: string; fingerprint: string; recordDigest: string;
    categoryId: string; value: number; preparedBy: string; approvedAliases?: string[];
  }[] = search.assignments.map(({ reviewedBy: _reviewedBy, clue: _clue, answer: _answer, ...item }) =>
    ({ ...item, preparedBy: search.method }));
  const categoryStats: { category: string; accepted: number; values: Record<number, number> }[] = [];
  for (const label of LABELS) {
    const candidates = (groups.get(label) ?? []).sort((a, b) =>
      a.difficulty - b.difficulty || a.item.fingerprint.localeCompare(b.item.fingerprint));
    const unique = candidates.filter(({ item }) => {
      if (identities.has(item.fingerprint)) return false;
      identities.add(item.fingerprint);
      return true;
    });
    if (unique.length < QUESTION_VALUES.length) continue;
    const id = `machine-${hash(label).slice(0, 20)}`;
    categories.push({ id, name: label, slug: id });
    const counts: Record<number, number> = Object.fromEntries(QUESTION_VALUES.map(value => [value, 0]));
    unique.forEach(({ item }, index) => {
      const value = QUESTION_VALUES[Math.floor(index * QUESTION_VALUES.length / unique.length)];
      counts[value]++;
      assignments.push({
        dataset: item.dataset, version: item.version, recordId: item.recordId, fingerprint: item.fingerprint,
        recordDigest: item.recordDigest, categoryId: id, value, preparedBy: method, approvedAliases: [],
      });
    });
    categoryStats.push({ category: label, accepted: unique.length, values: counts });
  }
  return {
    preparation: {
      method: 'model-ranked-quantiles-v8', model: classification.model, modelDigest: classification.modelDigest,
      categoryVerifier: classification.categoryVerifier,
      minCategoryMargin: MIN_CATEGORY_MARGIN, sampleDigest: sample.digest, excluded, categoryStats,
      searchProposalDigest: search.proposalDigest,
    },
    categories, assignments,
  };
}
