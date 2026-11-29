import { SQSEvent } from 'aws-lambda';

const processDeadline = jest.fn();
jest.mock('../lambda/game/quick-deadline', () => ({ processQuickDeadline: processDeadline }));
import { handler } from '../lambda/game/quick-deadline-worker';

describe('deadline worker', () => {
  beforeEach(() => processDeadline.mockReset());

  test('isolates failed messages and never logs message contents', async () => {
    processDeadline.mockResolvedValueOnce({ status: 'superseded' }).mockRejectedValueOnce(new Error('temporary error'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const message = (revision: number) => JSON.stringify({ roomCode: 'ABCD', revision, deadline: 1000, roomTtl: 5000 });
    const result = await handler({ Records: [
      { messageId: 'one', body: message(1) },
      { messageId: 'two', body: message(2) },
      { messageId: 'three', body: 'private invalid payload' },
    ] } as SQSEvent);
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'two' }, { itemIdentifier: 'three' }]);
    expect(processDeadline).toHaveBeenCalledTimes(2);
    expect(processDeadline.mock.calls[0][4]).toBe(1);
    expect(processDeadline.mock.calls[0][9]).toBe(5000);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private invalid payload');
    log.mockRestore();
  });
});
