import { createHash, randomBytes } from 'crypto';
import { CuratedQuestion } from './publication';
import { Dataset, SourceReference } from './records';
import { QuestionValue } from './selection';
import { BankCategory } from './generate';

export interface EvaluationItem {
  key: string;
  dataset: Dataset;
  categoryId: string;
  categoryName: string;
  value: QuestionValue;
  questionId: string;
  revision: string;
  clue: string;
  answer: string;
  aliases: string[];
  sources: SourceReference[];
}

export interface EvaluationSample {
  version: 1;
  bankVersion: string;
  seed: string;
  perStratum: number;
  stratification?: 'source-value';
  populationDigest: string;
  populations: { dataset: Dataset; categoryId?: string; value: QuestionValue; count: number; sampled: number }[];
  items: EvaluationItem[];
  digest: string;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function keyFor(dataset: Dataset, categoryId: string, value: QuestionValue, questionId: string): string {
  return hash([dataset, categoryId, value, questionId]);
}

export function createEvaluationSample(
  bankVersion: string, questions: readonly CuratedQuestion[], categories: readonly BankCategory[], perStratum: number,
  seed: string = randomBytes(32).toString('hex'),
  stratification: 'source-category-value' | 'source-value' = 'source-category-value',
): EvaluationSample {
  if (!bankVersion.trim() || !Number.isSafeInteger(perStratum) || perStratum < 1 || perStratum > 1000 ||
      !/^[a-f0-9]{64}$/.test(seed) ||
      (stratification !== 'source-category-value' && stratification !== 'source-value')) {
    throw new Error('Invalid evaluation sample settings');
  }
  const strata = new Map<string, { dataset: Dataset; categoryId?: string; value: QuestionValue; items: EvaluationItem[] }>();
  const categoryNames = new Map(categories.map(category => [category.id, category.name]));
  if (categoryNames.size !== categories.length || categories.some(category => !category.id.trim() || !category.name.trim())) {
    throw new Error('Invalid evaluation categories');
  }
  const seen = new Set<string>();
  for (const { question, categoryId, value } of questions) {
    const categoryName = categoryNames.get(categoryId);
    if (!categoryName) throw new Error('Evaluation assignment has an unknown category');
    for (const dataset of new Set(question.sources.map(source => source.dataset))) {
      const key = keyFor(dataset, categoryId, value, question.id);
      if (seen.has(key)) throw new Error('Duplicate evaluation assignment');
      seen.add(key);
      const stratumKey = JSON.stringify(stratification === 'source-value' ? [dataset, value] : [dataset, categoryId, value]);
      const stratum = strata.get(stratumKey) ?? {
        dataset, ...(stratification === 'source-value' ? {} : { categoryId }), value, items: [],
      };
      stratum.items.push({ key, dataset, categoryId, categoryName, value, questionId: question.id, revision: question.revision,
        clue: question.clue, answer: question.answer, aliases: [...question.aliases],
        sources: question.sources.filter(source => source.dataset === dataset)
          .slice().sort((a, b) => JSON.stringify([a.datasetVersion, a.recordId])
            .localeCompare(JSON.stringify([b.datasetVersion, b.recordId]))) });
      strata.set(stratumKey, stratum);
    }
  }
  if (!strata.size) throw new Error('Cannot sample an empty question bank');
  const populations: EvaluationSample['populations'] = [];
  const items: EvaluationItem[] = [];
  const populationItems: EvaluationItem[] = [];
  for (const [, stratum] of [...strata].sort(([a], [b]) => a.localeCompare(b))) {
    const ranked = stratum.items.sort((a, b) => hash([seed, a.key]).localeCompare(hash([seed, b.key])));
    populationItems.push(...ranked);
    const selected = ranked.slice(0, perStratum);
    populations.push({ dataset: stratum.dataset, ...(stratum.categoryId === undefined ? {} : { categoryId: stratum.categoryId }), value: stratum.value,
      count: ranked.length, sampled: selected.length });
    items.push(...selected);
  }
  const body = { version: 1 as const, bankVersion, seed, perStratum,
    ...(stratification === 'source-value' ? { stratification: 'source-value' as const } : {}),
    populationDigest: hash(populationItems), populations, items };
  return { ...body, digest: hash(body) };
}

export interface EvaluationReview {
  key: string;
  reviewer: string;
  accurate: boolean;
  categoryRelevant: boolean;
  difficultySuitable: boolean;
  selfContained?: boolean;
  answerUsable?: boolean;
  narrationContext: 'verified' | 'unavailable' | 'inaccurate';
  narrationFact?: string;
  narrationSource?: string;
  seconds: number;
  cost: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function interval(successes: number, total: number) {
  const p = successes / total;
  const z = 1.959963984540054;
  const denom = 1 + z * z / total;
  const center = (p + z * z / (2 * total)) / denom;
  const margin = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denom;
  return { rate: p, lower95: Math.max(0, center - margin), upper95: Math.min(1, center + margin) };
}

export function summarizeEvaluation(sample: EvaluationSample, review: unknown) {
  const { digest: sampleDigest, ...body } = sample;
  if (hash(body) !== sampleDigest || !Array.isArray(sample.items) || !sample.items.length) {
    throw new Error('Evaluation sample is invalid or changed');
  }
  if (!isObject(review) || review.sampleDigest !== sampleDigest || !Array.isArray(review.items)) {
    throw new Error('Evaluation review does not match the sample');
  }
  const expected = new Set(sample.items.map(item => item.key));
  if (expected.size !== sample.items.length) throw new Error('Evaluation sample has duplicate items');
  const reviews = new Map<string, EvaluationReview>();
  let hasUsabilityChecks: boolean | undefined;
  for (const value of review.items) {
    if (!isObject(value) || typeof value.key !== 'string' || !expected.has(value.key) || reviews.has(value.key) ||
        typeof value.reviewer !== 'string' || !value.reviewer.trim() ||
        typeof value.accurate !== 'boolean' || typeof value.categoryRelevant !== 'boolean' ||
        typeof value.difficultySuitable !== 'boolean' ||
        !['verified', 'unavailable', 'inaccurate'].includes(String(value.narrationContext)) ||
        typeof value.seconds !== 'number' || !Number.isFinite(value.seconds) || value.seconds < 0 ||
        typeof value.cost !== 'number' || !Number.isFinite(value.cost) || value.cost < 0) {
      throw new Error('Invalid or duplicate evaluation review');
    }
    const usabilityChecks = value.selfContained !== undefined || value.answerUsable !== undefined;
    if (usabilityChecks &&
        (typeof value.selfContained !== 'boolean' || typeof value.answerUsable !== 'boolean')) {
      throw new Error('Both selfContained and answerUsable must be boolean');
    }
    if (hasUsabilityChecks !== undefined && hasUsabilityChecks !== usabilityChecks) {
      throw new Error('Usability checks must be provided for every reviewed item');
    }
    hasUsabilityChecks = usabilityChecks;
    if (value.narrationContext !== 'verified' && value.narrationContext !== 'unavailable' &&
        value.narrationContext !== 'inaccurate') throw new Error('Invalid narration context assessment');
    if (value.narrationContext !== 'unavailable' &&
        (typeof value.narrationFact !== 'string' || !value.narrationFact.trim() ||
         typeof value.narrationSource !== 'string' || !value.narrationSource.trim())) {
      throw new Error('Narration assessments require a fact and source reference');
    }
    reviews.set(value.key, {
      key: value.key, reviewer: value.reviewer, accurate: value.accurate,
      categoryRelevant: value.categoryRelevant, difficultySuitable: value.difficultySuitable,
      ...(typeof value.selfContained === 'boolean' && typeof value.answerUsable === 'boolean'
        ? { selfContained: value.selfContained, answerUsable: value.answerUsable } : {}),
      narrationContext: value.narrationContext, seconds: value.seconds, cost: value.cost,
      ...(value.narrationContext === 'unavailable' ? {} : {
        narrationFact: String(value.narrationFact), narrationSource: String(value.narrationSource),
      }),
    });
  }
  if (reviews.size !== expected.size) throw new Error('Evaluation review is incomplete');
  const groups = sample.populations.map(population => {
    const rows = sample.items.filter(item => item.dataset === population.dataset &&
      (population.categoryId === undefined || item.categoryId === population.categoryId) && item.value === population.value);
    if (rows.length !== population.sampled || !rows.length || population.sampled > population.count) {
      throw new Error('Evaluation sample population is inconsistent');
    }
    const results = rows.map(item => {
      const result = reviews.get(item.key);
      if (!result) throw new Error('Evaluation review is incomplete');
      return result;
    });
    const count = (predicate: (item: EvaluationReview) => boolean) => results.filter(predicate).length;
    const n = results.length;
    return {
      ...population,
      accuracy: interval(count(item => item.accurate), n),
      relevance: interval(count(item => item.categoryRelevant), n),
      difficulty: interval(count(item => item.difficultySuitable), n),
      ...(hasUsabilityChecks ? {
        selfContained: interval(count(item => item.selfContained === true), n),
        answerUsable: interval(count(item => item.answerUsable === true), n),
        playable: interval(count(item => item.accurate && item.categoryRelevant &&
          item.selfContained === true && item.answerUsable === true), n),
      } : {}),
      narrationVerified: interval(count(item => item.narrationContext === 'verified'), n),
      narrationInaccurate: count(item => item.narrationContext === 'inaccurate'),
      seconds: results.reduce((sum, item) => sum + item.seconds, 0),
      cost: results.reduce((sum, item) => sum + item.cost, 0),
    };
  });
  return { version: 1, bankVersion: sample.bankVersion, sampleDigest, count: reviews.size, groups };
}
