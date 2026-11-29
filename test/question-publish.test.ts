import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { activateQuestionBank, stageQuestionBank } from '../lambda/question-bank/publish';
import { DatasetClearance } from '../lambda/question-bank/publication';
import { createQuestionRecord, Dataset } from '../lambda/question-bank/records';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: mockSend }) } };
});

describe('controlled question bank publishing', () => {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const datasets: Dataset[] = ['triviaqa', 'searchqa', 'quasar-t'];
  const clearances: DatasetClearance[] = datasets.map(dataset => ({
    dataset, version: 'fixture', rightsEvidence: 'synthetic fixture only', approvedBy: 'test',
  }));
  const categories = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `Category ${i}`, slug: `c${i}` }));
  const questions = categories.flatMap((category, i) => QUESTION_VALUES.map(value => ({
    categoryId: category.id, value, question: createQuestionRecord({
      source: { dataset: datasets[i % 3], datasetVersion: 'fixture', recordId: `${i}-${value}` },
      clue: `Synthetic clue ${i} ${value}`, answer: `Synthetic answer ${i} ${value}`,
    }),
  })));
  const conflict = () => Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
  });

  test('stages immutable items without activating the bank', async () => {
    const staged = await stageQuestionBank(db, 'bank', 'v1', clearances, categories, questions);
    expect(staged).toMatchObject({ version: 'v1', itemCount: 30, manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(mockSend.mock.calls.filter(([command]) => command instanceof PutCommand)).toHaveLength(31);
    expect(mockSend.mock.calls.filter(([command]) => command instanceof UpdateCommand)).toHaveLength(1);
    expect(mockSend.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    expect(mockSend.mock.calls[0][0].input.Item).toMatchObject({ status: 'staging', manifestHash: staged.manifestHash });
  });

  test('resumes identical staging and rejects a different item in the same version', async () => {
    const staged = await stageQuestionBank(db, 'bank', 'v1', clearances, categories, questions);
    mockSend.mockReset();
    mockSend.mockImplementation(async command => {
      if (command instanceof PutCommand) throw conflict();
      if (command instanceof GetCommand && command.input.Key?.PK === 'BANK_VERSION#v1') {
        return { Item: { status: 'staging', manifestHash: staged.manifestHash, itemCount: 30 } };
      }
      if (command instanceof GetCommand) return { Item: { PK: command.input.Key?.PK, SK: command.input.Key?.SK, different: true } };
      return {};
    });
    await expect(stageQuestionBank(db, 'bank', 'v1', clearances, categories, questions))
      .rejects.toThrow('conflicts with existing data');
    expect(mockSend.mock.calls.some(([command]) => command instanceof UpdateCommand)).toBe(false);
  });

  test('activation checks the full staged manifest and prior active version atomically', async () => {
    await activateQuestionBank(db, 'bank', 'v1', clearances, categories, questions, 'v0');
    const command = mockSend.mock.calls[0][0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    expect(command.input.TransactItems[0].ConditionCheck).toMatchObject({
      Key: { PK: 'BANK_VERSION#v1', SK: 'META' },
      ExpressionAttributeValues: { ':staged': 'staged', ':count': 30, ':hash': expect.stringMatching(/^[a-f0-9]{64}$/) },
    });

    expect(command.input.TransactItems[1].Put).toMatchObject({
      Item: { PK: 'BANK', SK: 'ACTIVE', version: 'v1' },
      ConditionExpression: '#version = :expected',
      ExpressionAttributeValues: { ':expected': 'v0' },
    });

  });

  test('binds machine preparation to the staged manifest and activation marker', async () => {
    const human = await stageQuestionBank(db, 'bank', 'v1', clearances, categories, questions);
    mockSend.mockClear();
    const machine = await stageQuestionBank(db, 'bank', 'v1', clearances, categories, questions, 'machine');
    expect(machine.manifestHash).not.toBe(human.manifestHash);
    mockSend.mockClear();
    await activateQuestionBank(db, 'bank', 'v1', clearances, categories, questions, null, 'machine');
    const transaction = mockSend.mock.calls[0][0].input.TransactItems;
    expect(transaction[0].ConditionCheck.ExpressionAttributeValues[':hash']).toBe(machine.manifestHash);
    expect(transaction[1].Put.Item.preparation).toBe('machine');
  });

  test('resumes an identical version even when its input order changes', async () => {
    const stored = new Map<string, Record<string, unknown>>();
    const itemKey = (key: Record<string, unknown>) => JSON.stringify([key.PK, key.SK]);
    mockSend.mockImplementation(async command => {
      if (command instanceof PutCommand && command.input.Item) {
        const key = itemKey(command.input.Item);
        if (stored.has(key)) throw conflict();
        stored.set(key, command.input.Item);
        return {};
      }
      if (command instanceof GetCommand && command.input.Key) return { Item: stored.get(itemKey(command.input.Key)) };
      if (command instanceof UpdateCommand && command.input.Key) {
        const item = stored.get(itemKey(command.input.Key));
        if (!item) throw new Error('Missing publication marker');
        item.status = 'staged';
        return {};
      }
      throw new Error('Unexpected request');
    });
    const first = await stageQuestionBank(db, 'bank', 'v1', clearances, categories, questions);
    const second = await stageQuestionBank(db, 'bank', 'v1', clearances, [...categories].reverse(), [...questions].reverse());
    expect(second).toEqual(first);
    expect(stored.size).toBe(31);
  });

  test('does not perform any writes without all source clearance', async () => {
    await expect(stageQuestionBank(db, 'bank', 'v1', clearances.slice(0, 2), categories, questions)).rejects.toThrow('clearance');
    expect(mockSend).not.toHaveBeenCalled();
  });
});
