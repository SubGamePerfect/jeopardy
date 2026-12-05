import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { readOwnedSavedBoard, savedBoardCategories } from '../lambda/game/saved-board';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const mockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  ...jest.requireActual('@aws-sdk/lib-dynamodb'),
  DynamoDBDocumentClient: { from: () => ({ send: mockSend }) },
}));
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const category = { name: 'My category', slug: 'mine', questions: QUESTION_VALUES.map(value => ({
  value, clue: `My clue ${value}`, answer: `My answer ${value}`,
})) };

afterEach(() => mockSend.mockReset());

test('only reads categories after confirming ownership and strips client/bank provenance from the snapshot', async () => {
  mockSend.mockResolvedValueOnce({});
  await expect(readOwnedSavedBoard(ddb, 'sets', 'other-user', 'set')).rejects.toMatchObject({ statusCode: 404 });
  expect(mockSend).toHaveBeenCalledTimes(1);
  expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
  expect(mockSend.mock.calls[0][0].input.Key).toEqual({ PK: 'USER#other-user', SK: 'SET#set' });
  mockSend.mockReset();
  mockSend.mockResolvedValueOnce({ Item: { title: 'My set', categoryRevision: 3 } })
    .mockResolvedValueOnce({ Items: [{ category: { ...category, questions: category.questions.map(q => ({ ...q, bankOrigin: { questionId: 'bank-id' } })) } }] });
  const result = await readOwnedSavedBoard(ddb, 'sets', 'owner', 'set');
  expect(result.source.board[0].questions[0]).toMatchObject({ clue: 'My clue 100', answer: 'My answer 100', aliases: [] });
  expect(JSON.stringify(result.source)).not.toContain('bank-id');
  expect(result.categoryRevision).toBe(3);
});

test('rejects empty, incomplete, duplicate-value, and oversized-category-count boards rather than generating replacements', () => {
  for (const categories of [
    [], [{ ...category, questions: category.questions.slice(1) }],
    [{ ...category, questions: category.questions.map(q => ({ ...q, answer: ' ' })) }],
    [{ ...category, questions: category.questions.map(q => ({ ...q, value: 100 })) }],
    Array.from({ length: 7 }, (_, i) => ({ ...category, slug: `c${i}` })),
  ]) {
    expect(() => savedBoardCategories('set', categories)).toThrow();
  }
});
