const RETRYABLE_REASONS = new Set(['None', 'ConditionalCheckFailed', 'TransactionConflict']);

export async function retryQuickConflict<T>(operation: () => Promise<T>, attempts = 3): Promise<T> {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) throw new Error('Invalid retry limit');
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TransactionCanceledException' ||
          !('CancellationReasons' in error) || !Array.isArray(error.CancellationReasons)) throw error;
      const reasons = error.CancellationReasons;
      if (!reasons.length ||
          reasons.some(reason => typeof reason?.Code !== 'string' || !RETRYABLE_REASONS.has(reason.Code)) ||
          !reasons.some(reason => reason.Code === 'ConditionalCheckFailed' || reason.Code === 'TransactionConflict') ||
          attempt === attempts) throw error;
    }
  }
  throw new Error('Quick game retry limit exceeded');
}
