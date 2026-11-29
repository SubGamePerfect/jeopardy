import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';
import { QuickCategory, startQuickGame } from '../lambda/game/quick-game';
import { newQuickSession } from '../lambda/game/quick-session';
import { processQuickDeadline } from '../lambda/game/quick-deadline';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('quick deadline processing', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const timing = { chooseMs: 100, buzzMs: 100, answerMs: 100 };
  const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
    name: `Category ${i}`, slug: `c${i}`,
    questions: QUESTION_VALUES.map(value => {
      const question = createQuestionRecord({
        source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${i}-${value}` },
        clue: `Clue ${i} ${value}`, answer: `Secret ${i} ${value}`,
      });
      return { id: question.id, value, clue: question.clue, answer: question.answer, aliases: [] };
    }),
  }));
  const session = newQuickSession(startQuickGame(board, [
    { id: 'one', name: 'One', score: 0, connected: true },
  ], () => 0), 1000, timing);
  const room = {
    mode: 'quick', status: 'active', ttl: 5000, quickRevision: 0, quickSession: session,
    quickHistoryIds: [`BROWSER#${'a'.repeat(64)}`],
  };
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: room };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error('Unexpected request');
    });
  });

  test('advances a due deadline and records the exposed clue atomically', async () => {
    const result = await processQuickDeadline(db, 'games', 'bank', 'ABCD', 0, 1100, timing, () => 1100, () => 0);
    expect(result.status).toBe('advanced');
    if (result.status !== 'advanced') throw new Error('Expected advanced state');
    expect(result.state.active?.clue).toBe('Clue 0 100');
    expect(JSON.stringify(result)).not.toContain('Secret');
    const transaction = mockSend.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0];
    expect(transaction.input.TransactItems.some((item: { Update?: { Key?: { SK?: string } } }) =>
      item.Update?.Key?.SK === 'GLOBAL')).toBe(true);
  });

  test('ignores stale schedules and rejects an early invocation', async () => {
    await expect(processQuickDeadline(db, 'games', 'bank', 'ABCD', 1, 1100, timing, () => 1100))
      .resolves.toEqual({ status: 'superseded' });
    await expect(processQuickDeadline(db, 'games', 'bank', 'ABCD', 0, 1100, timing, () => 1099))
      .rejects.toThrow('not expired');
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
  });

  test('reloads after a conflict and ignores an already advanced deadline', async () => {
    let writes = 0;
    mockSend.mockImplementation(async command => {
      if (command instanceof GetCommand) return { Item: writes ? {
        ...room, quickRevision: 1, quickSession: { ...session, revision: 1, deadline: 1200 },
      } : room };
      writes++;
      throw Object.assign(new Error('canceled'), {
        name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      });

      test('ignores a stale timer from a previous room incarnation', async () => {
        await expect(processQuickDeadline(db, 'games', 'bank', 'ABCD', 0, 1100, timing, () => 1100, () => 0, 4999))
          .resolves.toEqual({ status: 'superseded' });
        expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
      });
    });
    await expect(processQuickDeadline(db, 'games', 'bank', 'ABCD', 0, 1100, timing, () => 1100))
      .resolves.toEqual({ status: 'superseded' });
    expect(writes).toBe(1);
  });
});
