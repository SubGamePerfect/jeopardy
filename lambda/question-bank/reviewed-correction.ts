import { SourceRecordError } from './records';

export interface ReviewedCorrection {
  clue?: string;
  answer?: string;
  evidence: string;
  reviewedBy: string;
}

export function parseReviewedCorrection(value: unknown): ReviewedCorrection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SourceRecordError('Correction requires text, evidence and reviewer');
  }
  const item = value as Record<string, unknown>;
  if ((item.clue === undefined && item.answer === undefined) ||
      (item.clue !== undefined && (typeof item.clue !== 'string' || !item.clue.trim())) ||
      (item.answer !== undefined && (typeof item.answer !== 'string' || !item.answer.trim())) ||
      typeof item.evidence !== 'string' || !item.evidence.trim() ||
      typeof item.reviewedBy !== 'string' || !item.reviewedBy.trim()) {
    throw new SourceRecordError('Correction requires text, evidence and reviewer');
  }
  return {
    ...(typeof item.clue === 'string' ? { clue: item.clue.trim() } : {}),
    ...(typeof item.answer === 'string' ? { answer: item.answer.trim() } : {}),
    evidence: item.evidence.trim(), reviewedBy: item.reviewedBy.trim(),
  };
}
