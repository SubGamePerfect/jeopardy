import { normalizeAnswer } from '../game/answers';
import { SourceRecordError } from './records';

export interface ReviewedAlias {
  answer: string;
  evidence: string;
  reviewedBy: string;
}

export function parseReviewedAliases(value: unknown): ReviewedAlias[] {
  if (!Array.isArray(value)) throw new SourceRecordError('Reviewed aliases must be an array');
  const seen = new Set<string>();
  return value.map(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new SourceRecordError('Reviewed aliases require an answer, evidence and reviewer');
    }
    const alias: Record<string, unknown> = item;
    if (typeof alias.answer !== 'string' || !alias.answer.trim() ||
        typeof alias.evidence !== 'string' || !alias.evidence.trim() ||
        typeof alias.reviewedBy !== 'string' || !alias.reviewedBy.trim()) {
      throw new SourceRecordError('Reviewed aliases require an answer, evidence and reviewer');
    }
    const key = normalizeAnswer(alias.answer);
    if (seen.has(key)) throw new SourceRecordError('Reviewed aliases must be distinct');
    seen.add(key);
    return { answer: alias.answer.trim().replace(/\s+/gu, ' '),
      evidence: alias.evidence.trim(), reviewedBy: alias.reviewedBy.trim() };
  });
}
