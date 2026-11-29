import { BankCategory } from './generate';
import { Dataset, QuestionRecord, questionFingerprint, questionRevision } from './records';
import { QuestionValue, QUESTION_VALUES } from './selection';

export interface DatasetClearance {
  dataset: Dataset;
  version: string;
  rightsEvidence: string;
  approvedBy: string;
}

export interface CuratedQuestion {
  question: QuestionRecord;
  categoryId: string;
  value: QuestionValue;
}

export interface BankItem {
  PK: string;
  SK: string;
  [key: string]: unknown;
}

export interface BankPublication {
  version: string;
  items: BankItem[];
  activation: BankItem;
}

const DATASETS: Dataset[] = ['triviaqa', 'searchqa', 'quasar-t'];

export function validateClearances(clearances: readonly DatasetClearance[]): void {
  if (clearances.length !== DATASETS.length || new Set(clearances.map(item => item.dataset)).size !== DATASETS.length ||
      DATASETS.some(dataset => !clearances.some(item => item.dataset === dataset)) ||
      clearances.some(item => !item.version.trim() || !item.rightsEvidence.trim() || !item.approvedBy.trim())) {
    throw new Error('All datasets require documented clearance');
  }
}

export function preparePublication(
  version: string,
  clearances: readonly DatasetClearance[],
  categories: readonly BankCategory[],
  questions: readonly CuratedQuestion[],
  preparation?: 'machine',
): BankPublication {
  if (!version.trim() || version.includes('#')) throw new Error('Invalid bank version');
  validateClearances(clearances);
  if (categories.length < 5 || new Set(categories.map(item => item.id)).size !== categories.length ||
      new Set(categories.map(item => item.slug)).size !== categories.length ||
      categories.some(item => !item.id.trim() || item.id.includes('#') || !item.slug.trim() || !item.name.trim())) {
    throw new Error('At least five distinct valid categories are required');
  }
  const clearanceMap = new Map(clearances.map(item => [item.dataset, item]));
  const categoryIds = new Set(categories.map(item => item.id));
  const seen = new Set<string>();
  const revisions = new Map<string, string>();
  const represented = new Set<Dataset>();
  const counts = new Map<string, Set<QuestionValue>>();
  const items: BankItem[] = categories.map(category => ({
    PK: `CATALOG#${version}`, SK: `CATEGORY#${category.id}`,
    id: category.id, slug: category.slug, name: category.name,
  }));
  for (const curated of questions) {
    const { question, categoryId, value } = curated;
    if (!categoryIds.has(categoryId) || !QUESTION_VALUES.includes(value) ||
        !question.id || !question.clue?.trim() || !question.answer?.trim() ||
        question.id !== questionFingerprint(question.clue, question.answer) ||
        !/^[a-f0-9]{64}$/.test(question.revision) ||
        !Array.isArray(question.aliases) || question.aliases.some(alias => typeof alias !== 'string' || !alias.trim()) ||
        question.revision !== questionRevision(question.clue, question.answer, question.aliases) ||
        !Array.isArray(question.sources) || !question.sources.length) {
      throw new Error('Invalid curated question');
    }
    for (const source of question.sources) {
      const clearance = clearanceMap.get(source.dataset);
      if (!clearance || clearance.version !== source.datasetVersion || !source.recordId.trim()) {
        throw new Error('Question contains an uncleared source');
      }
      represented.add(source.dataset);
    }
    const priorRevision = revisions.get(question.id);
    if (priorRevision !== undefined && priorRevision !== question.revision) {
      throw new Error('Question assignments have inconsistent revisions');
    }
    revisions.set(question.id, question.revision);
    const key = `${categoryId}#${value}#${question.id}`;
    if (seen.has(key)) throw new Error('Duplicate question assignment');
    seen.add(key);
    const values = counts.get(categoryId) ?? new Set<QuestionValue>();
    values.add(value);
    counts.set(categoryId, values);
    items.push({
      PK: `CATEGORY#${version}#${categoryId}#VALUE#${value}`,
      SK: `QUESTION#${question.id}`, question,
    });
  }
  if (DATASETS.some(dataset => !represented.has(dataset)) ||
      categories.some(category => QUESTION_VALUES.some(value => !counts.get(category.id)?.has(value)))) {
    throw new Error('Bank must contain all sources and all question values for every category');
  }
  return {
    version,
    items,
    activation: {
      PK: 'BANK', SK: 'ACTIVE', status: 'ready', version,
      ...(preparation === undefined ? {} : { preparation }),
      clearedSources: DATASETS,
      clearances: clearances.map(item => ({ ...item })),
    },
  };
}
