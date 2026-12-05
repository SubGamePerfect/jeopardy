import { parseQuasarTRecord } from './quasar';
import { parseSearchQaRecord } from './searchqa';
import { parseTriviaQaRecord } from './triviaqa';
import { CuratedQuestion, DatasetClearance, validateClearances } from './publication';
import { createQuestionRecord, Dataset, mergeQuestionRecords, QuestionRecord, SourceRecordError } from './records';
import { QuestionValue, QUESTION_VALUES } from './selection';
import { parseReviewedAliases, ReviewedAlias } from './reviewed-aliases';
import { parseReviewedCorrection, ReviewedCorrection } from './reviewed-correction';
import { machineAnswerAliases } from './machine-answers';

export interface CurationInput {
  dataset: Dataset;
  version: string;
  recordId: string;
  record: unknown;
  categoryId: string;
  value: QuestionValue;
  approvedAliases?: string[];
  reviewedAliases?: ReviewedAlias[];
  correction?: ReviewedCorrection;
}

export interface CurationRejection {
  dataset: Dataset;
  version: string;
  recordId: string;
  reason: string;
}

export function curateQuestions(
  inputs: Iterable<CurationInput>,
  clearances: readonly DatasetClearance[],
  categoryIds: ReadonlySet<string>,
  options: { machinePrepared?: boolean } = {},
): { questions: CuratedQuestion[]; rejected: CurationRejection[] } {
  validateClearances(clearances);
  const allowedVersions = new Map(clearances.map(clearance => [clearance.dataset, clearance.version]));
  const groups = new Map<string, { records: QuestionRecord[]; assignments: Map<string, { categoryId: string; value: QuestionValue }> }>();
  const rejected: CurationRejection[] = [];
  const sourceKeys = new Set<string>();
  for (const input of inputs) {
    if (allowedVersions.get(input.dataset) !== input.version) {
      throw new Error('Input source or version is not cleared');
    }
    if (!input.recordId.trim()) throw new Error('A stable source record ID is required');
    const sourceKey = JSON.stringify([input.dataset, input.version, input.recordId]);
    if (sourceKeys.has(sourceKey)) throw new Error('Duplicate source record ID');
    sourceKeys.add(sourceKey);
    if (!categoryIds.has(input.categoryId) || !QUESTION_VALUES.includes(input.value)) {
      rejected.push({ dataset: input.dataset, version: input.version, recordId: input.recordId, reason: 'Invalid category or difficulty assignment' });
      continue;
    }
    let question: QuestionRecord;
    try {
      switch (input.dataset) {
        case 'triviaqa':
          question = parseTriviaQaRecord(input.record, input.version);
          break;
        case 'searchqa':
          question = parseSearchQaRecord(input.record, input.version, input.recordId).question;
          break;
        case 'quasar-t':
          question = parseQuasarTRecord(input.record, input.version);
          break;
        default:
          throw new SourceRecordError('Unsupported dataset');
      }
      if (question.sources[0].recordId !== input.recordId) throw new SourceRecordError('Source record ID mismatch');
      if (question.aliases.length && input.approvedAliases === undefined) {
        throw new SourceRecordError('Answer aliases require explicit review');
      }
      if (input.approvedAliases !== undefined) {
        if (!Array.isArray(input.approvedAliases) ||
            input.approvedAliases.some(alias => typeof alias !== 'string' || !question.aliases.includes(alias)) ||
            new Set(input.approvedAliases).size !== input.approvedAliases.length) {
          throw new SourceRecordError('Approved aliases must be distinct source aliases');
        }
      }
      const aliases = [...(input.approvedAliases ?? []),
        ...(input.reviewedAliases === undefined ? [] : parseReviewedAliases(input.reviewedAliases).map(item => item.answer))];
      const correction = input.correction === undefined ? undefined : parseReviewedCorrection(input.correction);
      if (options.machinePrepared) aliases.push(...machineAnswerAliases(question.clue, question.answer));
      question = createQuestionRecord({ source: question.sources[0],
        clue: correction?.clue ?? question.clue, answer: correction?.answer ?? question.answer, aliases });
    } catch (error) {
      if (!(error instanceof SourceRecordError)) throw error;
      rejected.push({ dataset: input.dataset, version: input.version, recordId: input.recordId, reason: error.message });
      continue;
    }
    const group: { records: QuestionRecord[]; assignments: Map<string, { categoryId: string; value: QuestionValue }> } =
      groups.get(question.id) ?? { records: [], assignments: new Map() };
    group.records.push(question);
    group.assignments.set(JSON.stringify([input.categoryId, input.value]), { categoryId: input.categoryId, value: input.value });
    groups.set(question.id, group);
  }
  const questions: CuratedQuestion[] = [];
  for (const group of groups.values()) {
    const question = mergeQuestionRecords(group.records);
    for (const assignment of group.assignments.values()) questions.push({ question, ...assignment });
  }
  return { questions, rejected };
}
