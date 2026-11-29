import { BankCategory, generateBoard } from './generate';
import { CurationInput, curateQuestions } from './curation';
import { DatasetClearance, preparePublication } from './publication';
import { Dataset } from './records';
import { Candidate, QuestionValue, QUESTION_VALUES } from './selection';
import { findNearDuplicates } from './near-duplicates';
import { parseReviewedAliases } from './reviewed-aliases';
import { parseReviewedCorrection } from './reviewed-correction';

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function nonempty(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function dataset(value: unknown): Dataset {
  if (value !== 'triviaqa' && value !== 'searchqa' && value !== 'quasar-t') throw new Error('Invalid dataset');
  return value;
}

function questionValue(value: unknown): value is QuestionValue {
  return QUESTION_VALUES.some(valid => valid === value);
}

export function prepareOperatorInput(value: unknown) {
  const input = object(value, 'input');
  const version = nonempty(input.version, 'version');
  if (input.preparation !== undefined && input.preparation !== 'machine') {
    throw new Error('Invalid preparation method');
  }
  if (!Array.isArray(input.clearances) || !Array.isArray(input.categories) || !Array.isArray(input.records)) {
    throw new Error('clearances, categories and records must be arrays');
  }
  const clearances: DatasetClearance[] = input.clearances.map((value: unknown) => {
    const entry = object(value, 'clearance');
    return {
      dataset: dataset(entry.dataset),
      version: nonempty(entry.version, 'clearance version'),
      rightsEvidence: nonempty(entry.rightsEvidence, 'rightsEvidence'),
      approvedBy: nonempty(entry.approvedBy, 'approvedBy'),
    };
  });
  const categories: BankCategory[] = input.categories.map((value: unknown) => {
    const entry = object(value, 'category');
    return { id: nonempty(entry.id, 'category id'), name: nonempty(entry.name, 'category name'), slug: nonempty(entry.slug, 'category slug') };
  });
  const records: CurationInput[] = input.records.map((value: unknown) => {
    const entry = object(value, 'record assignment');
    if (input.preparation === 'machine' &&
        (typeof entry.preparedBy !== 'string' || !entry.preparedBy.trim() || entry.reviewedBy !== undefined ||
         entry.reviewedAliases !== undefined || entry.correction !== undefined ||
         (entry.approvedAliases !== undefined && (!Array.isArray(entry.approvedAliases) || entry.approvedAliases.length)))) {
      throw new Error('Invalid machine-prepared assignment');
    }
    if (!questionValue(entry.value)) {
      throw new Error('Invalid question value');
    }
    if (entry.approvedAliases !== undefined &&
        (!Array.isArray(entry.approvedAliases) || entry.approvedAliases.some(alias => typeof alias !== 'string'))) {
      throw new Error('Invalid approved aliases');
    }
    return {
      dataset: dataset(entry.dataset), version: nonempty(entry.version, 'record version'),
      recordId: nonempty(entry.recordId, 'recordId'), record: entry.record,
      categoryId: nonempty(entry.categoryId, 'categoryId'), value: entry.value,
      ...(entry.approvedAliases === undefined ? {} : { approvedAliases: entry.approvedAliases as string[] }),
      ...(entry.reviewedAliases === undefined ? {} : { reviewedAliases: parseReviewedAliases(entry.reviewedAliases) }),
      ...(entry.correction === undefined ? {} : { correction: parseReviewedCorrection(entry.correction) }),
    };
  });
  const curated = curateQuestions(records, clearances, new Set(categories.map(category => category.id)),
    { machinePrepared: input.preparation === 'machine' });
  const countsByCategory = new Map(categories.map(category => [category.id,
    Object.fromEntries(QUESTION_VALUES.map(value => [value, 0])) as Record<number, number>]));
  for (const item of curated.questions) {
    const counts = countsByCategory.get(item.categoryId);
    if (!counts) throw new Error('Curated question has an unknown category');
    counts[item.value]++;
  }
  const counts = [...countsByCategory].map(([categoryId, values]) => ({ categoryId, values }));
  const nearDuplicates = findNearDuplicates(curated.questions.map(item => item.question));
  return { version, preparation: input.preparation === 'machine' ? 'machine' as const : undefined,
    clearances, categories, ...curated, counts, nearDuplicates, inputCount: records.length };
}

export function validateOperatorPublication(prepared: ReturnType<typeof prepareOperatorInput>): void {
  if (prepared.rejected.length) throw new Error('Resolve quarantined records before staging');
  if (prepared.nearDuplicates.length) throw new Error('Resolve possible near-duplicate questions before staging');
  preparePublication(prepared.version, prepared.clearances, prepared.categories, prepared.questions, prepared.preparation);
  const candidates: Candidate[] = prepared.questions.map(item => ({
    categoryId: item.categoryId, value: item.value, question: item.question,
  }));
  generateBoard(prepared.categories, candidates, upper => upper - 1);
}
