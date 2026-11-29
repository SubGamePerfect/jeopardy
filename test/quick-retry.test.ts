import { retryQuickConflict } from '../lambda/game/quick-retry';

function canceled(codes: string[]): Error {
  return Object.assign(new Error('transaction canceled'), {
    name: 'TransactionCanceledException', CancellationReasons: codes.map(Code => ({ Code })),
  });
}

describe('quick game conflict retry', () => {
  test('retries known canceled conditional conflicts and returns a fresh result', async () => {
    const operation = jest.fn().mockRejectedValueOnce(canceled(['ConditionalCheckFailed', 'None']))
      .mockRejectedValueOnce(canceled(['TransactionConflict'])).mockResolvedValueOnce('ok');
    await expect(retryQuickConflict(operation)).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(3);
  });

  test('does not retry unknown or potentially successful failures', async () => {
    for (const error of [
      new Error('network timeout'), canceled(['ValidationError']),
      Object.assign(new Error('missing reason'), { name: 'TransactionCanceledException' }),
      canceled(['None']),
    ]) {
      const operation = jest.fn().mockRejectedValue(error);
      await expect(retryQuickConflict(operation)).rejects.toBe(error);
      expect(operation).toHaveBeenCalledTimes(1);
    }
  });

  test('stops and propagates the final cancellation', async () => {
    const failure = canceled(['ConditionalCheckFailed']);
    const operation = jest.fn().mockRejectedValue(failure);
    await expect(retryQuickConflict(operation, 2)).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(2);
  });
});
