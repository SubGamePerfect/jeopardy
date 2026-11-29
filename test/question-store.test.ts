import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { BankUnavailableError, QuestionBank } from '../lambda/question-bank/store';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

const bank = new QuestionBank(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'bank');
const question = createQuestionRecord({
  source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: '1' },
  clue: 'A synthetic clue', answer: 'A synthetic answer',
});

describe('question bank store', () => {
  beforeEach(() => mockSend.mockReset());

  test('requires all three sources to be declared cleared', async () => {
    mockSend.mockResolvedValueOnce({ Item: { status: 'ready', version: 'v1', clearedSources: ['triviaqa', 'searchqa'] } });
    await expect(bank.categories()).rejects.toBeInstanceOf(BankUnavailableError);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test('loads the versioned catalog after the release gate', async () => {
    mockSend.mockResolvedValueOnce({
      Item: { status: 'ready', version: 'v1', clearedSources: ['triviaqa', 'searchqa', 'quasar-t'] },
    }).mockResolvedValueOnce({ Items: [{ id: 'history', name: 'History', slug: 'history' }] });
    await expect(bank.categories()).resolves.toEqual([{ id: 'v1#history', name: 'History', slug: 'history' }]);
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(mockSend.mock.calls[1][0]).toBeInstanceOf(QueryCommand);
    expect(mockSend.mock.calls[1][0].input.ConsistentRead).toBe(true);
  });

  test('reads a bounded candidate window and attaches user and global usage', async () => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Responses: { bank: [
        { PK: `QUESTION#${question.id}`, SK: 'GLOBAL', lastUsedAt: 10 },
        { PK: `QUESTION#${question.id}`, SK: 'USER#u1', lastUsedAt: 20 },
      ] } });
    const result = await bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1');
    expect(result).toEqual([{ question, categoryId: 'v1#history', value: 100, globalLastUsedAt: 10, participantLastUsedAt: 20 }]);
    expect(mockSend.mock.calls[2][0]).toBeInstanceOf(BatchGetCommand);
    expect(mockSend.mock.calls[0][0].input.Limit).toBe(30);
    expect(mockSend.mock.calls[0][0].input.ConsistentRead).toBe(true);
  });

  test('continues a size-limited page and caps the wrapped candidate window at 30', async () => {
    const questions = Array.from({ length: 31 }, (_, index) => createQuestionRecord({
      source: { dataset: 'quasar-t', datasetVersion: 'fixture', recordId: String(index) },
      clue: `Synthetic clue ${index}`, answer: `Synthetic answer ${index}`,
    }));
    const items = (start: number, end: number) => questions.slice(start, end)
      .map(item => ({ SK: `QUESTION#${item.id}`, question: item }));
    const cursor = { PK: 'partition', SK: 'cursor' };
    mockSend.mockResolvedValueOnce({ Items: items(0, 10), LastEvaluatedKey: cursor })
      .mockResolvedValueOnce({ Items: items(10, 20) })
      .mockResolvedValueOnce({ Items: items(20, 30) })
      .mockResolvedValueOnce({ Responses: { bank: [] } });
    const result = await bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1');
    expect(result).toHaveLength(30);
    expect(mockSend.mock.calls[1][0].input).toMatchObject({ ExclusiveStartKey: cursor, Limit: 20 });
    expect(mockSend.mock.calls[2][0].input).toMatchObject({
      KeyConditionExpression: 'PK = :pk AND SK < :pivot', Limit: 10, ConsistentRead: true,
    });
    expect(mockSend).toHaveBeenCalledTimes(4);
  });

  test('fails explicitly on a non-progressing candidate page', async () => {
    mockSend.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: { PK: 'partition', SK: 'cursor' } });
    await expect(bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1'))
      .rejects.toThrow('Invalid question bank candidate page');
  });

  test('backs off and retries only unprocessed history keys', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    const retryBank = new QuestionBank(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'bank', sleep);
    const pending = { PK: `QUESTION#${question.id}`, SK: 'USER#u1' };
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Responses: { bank: [{ PK: pending.PK, SK: 'GLOBAL', lastUsedAt: 10 }] },
        UnprocessedKeys: { bank: { Keys: [pending] } } })
      .mockResolvedValueOnce({ Responses: { bank: [{ ...pending, lastUsedAt: 20 }] } });
    const result = await retryBank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1');
    expect(result[0]).toMatchObject({ globalLastUsedAt: 10, participantLastUsedAt: 20 });
    expect(mockSend.mock.calls[3][0].input.RequestItems.bank.Keys).toEqual([pending]);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
    expect(sleep.mock.calls[0][0]).toBeLessThanOrEqual(25);
  });

  test('fails after bounded retries when history keys remain unprocessed', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    const retryBank = new QuestionBank(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'bank', sleep);
    const pending = { PK: `QUESTION#${question.id}`, SK: 'USER#u1' };
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValue({ UnprocessedKeys: { bank: { Keys: [pending] } } });
    await expect(retryBank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1'))
      .rejects.toThrow('Could not read question usage history');
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(mockSend).toHaveBeenCalledTimes(7);
  });

  test('rejects invalid bank entries instead of returning malformed clues', async () => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question: { ...question, answer: 'Tampered' } }] })
      .mockResolvedValueOnce({ Items: [] });
    await expect(bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1'))
      .rejects.toThrow('Invalid question bank record');
  });

  test('rejects stale revisions for question variants', async () => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question: { ...question, aliases: ['changed'] } }] })
      .mockResolvedValueOnce({ Items: [] });
    await expect(bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], 'u1'))
      .rejects.toThrow('Invalid question bank record');
  });

  test('uses the most recent exposure among all participants', async () => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Responses: { bank: [
        { PK: `QUESTION#${question.id}`, SK: 'USER#first', lastUsedAt: 10 },
        { PK: `QUESTION#${question.id}`, SK: 'USER#second', lastUsedAt: 40 },
      ] } });
    const result = await bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], ['first', 'second', 'first']);
    expect(result[0].participantLastUsedAt).toBe(40);
    expect(mockSend.mock.calls[2][0].input.RequestItems.bank.Keys).toHaveLength(3);
  });

  test('ignores expired participant usage even before DynamoDB deletes it', async () => {
    mockSend.mockResolvedValueOnce({ Items: [{ SK: `QUESTION#${question.id}`, question }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Responses: { bank: [
        { PK: `QUESTION#${question.id}`, SK: 'USER#first', lastUsedAt: 10, ttl: 1 },
        { PK: `QUESTION#${question.id}`, SK: 'GLOBAL', lastUsedAt: 20 },
      ] } });
    const result = await bank.candidates({ id: 'v1#history', name: 'History', slug: 'history' }, [100], ['first']);
    expect(result[0].participantLastUsedAt).toBeUndefined();
    expect(result[0].globalLastUsedAt).toBe(20);
  });

  test('chunks participant history reads at the DynamoDB batch limit', async () => {
    const questions = Array.from({ length: 34 }, (_, index) => createQuestionRecord({
      source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: String(index) },
      clue: `Synthetic clue ${index}`, answer: `Synthetic answer ${index}`,
    }));
    const items = (start: number, end: number) => questions.slice(start, end)
      .map(item => ({ SK: `QUESTION#${item.id}`, question: item }));
    mockSend.mockResolvedValueOnce({ Items: items(0, 30) })
      .mockResolvedValueOnce({ Items: items(30, 34) })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Responses: { bank: [] } })
      .mockResolvedValueOnce({ Responses: { bank: [
        { PK: `QUESTION#${questions[33].id}`, SK: 'USER#second', lastUsedAt: 50 },
      ] } });
    const result = await bank.candidates(
      { id: 'v1#history', name: 'History', slug: 'history' }, [100, 200], ['first', 'second'],
    );
    expect(mockSend.mock.calls[3][0].input.RequestItems.bank.Keys).toHaveLength(100);
    expect(mockSend.mock.calls[4][0].input.RequestItems.bank.Keys).toHaveLength(2);
    expect(result[33].participantLastUsedAt).toBe(50);
  });
});
