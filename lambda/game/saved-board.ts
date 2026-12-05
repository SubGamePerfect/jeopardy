import { createHash } from 'crypto';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { QuickCategory } from './quick-game';
import { QUESTION_VALUES, QuestionValue } from '../question-bank/selection';

export class SavedBoardError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

export interface SavedBoard {
  setId: string;
  title: string;
  board: QuickCategory[];
}

export interface OwnedSavedBoard {
  source: SavedBoard;
  tableName: string;
  userId: string;
  categoryRevision: number | undefined;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isQuestionValue(value: unknown): value is QuestionValue {
  return QUESTION_VALUES.some(candidate => candidate === value);
}

export function savedBoardCategories(setId: string, categories: unknown): QuickCategory[] {
  if (!Array.isArray(categories) || categories.length < 1 || categories.length > 6) {
    throw new SavedBoardError('Host for me requires 1 to 6 complete categories.', 400);
  }
  const board = categories.map((category: unknown): QuickCategory => {
    if (!object(category) || typeof category.name !== 'string' || !category.name.trim() ||
        typeof category.slug !== 'string' || !category.slug.trim() || !Array.isArray(category.questions) ||
        category.questions.length !== 5) {
      throw new SavedBoardError('Complete every category before using Host for me.', 400);
    }
    const slug = category.slug;
    const questions = category.questions.map((question: unknown) => {
      if (!object(question) || !isQuestionValue(question.value) ||
          typeof question.clue !== 'string' || !question.clue.trim() ||
          typeof question.answer !== 'string' || !question.answer.trim()) {
        throw new SavedBoardError('Complete every question and answer before using Host for me.', 400);
      }
      return {
        id: createHash('sha256').update(JSON.stringify(['saved-set', setId, slug, question.value, question.clue, question.answer])).digest('hex'),
        value: question.value, clue: question.clue, answer: question.answer, aliases: [],
      };
    });
    if (new Set(questions.map(question => question.value)).size !== 5) {
      throw new SavedBoardError('Each category must have one question for each dollar value.', 400);
    }
    return { name: category.name, slug, questions };
  });
  if (new Set(board.map(category => category.slug)).size !== board.length) {
    throw new SavedBoardError('Categories must have distinct identifiers.', 400);
  }
  if (Buffer.byteLength(JSON.stringify(board), 'utf8') > 200_000) {
    throw new SavedBoardError('This board is too large for automatic hosting.', 400);
  }
  return board;
}

export async function readOwnedSavedBoard(
  ddb: DynamoDBDocumentClient, tableName: string, userId: string, setId: string,
): Promise<OwnedSavedBoard> {
  const result = await ddb.send(new GetCommand({
    TableName: tableName, Key: { PK: `USER#${userId}`, SK: `SET#${setId}` }, ConsistentRead: true,
  }));
  if (!result.Item) throw new SavedBoardError('Set not found.', 404);
  const { title, categoryRevision } = result.Item;
  if (typeof title !== 'string' || (categoryRevision !== undefined &&
      (!Number.isSafeInteger(categoryRevision) || categoryRevision < 0))) {
    throw new Error('Invalid saved set metadata');
  }
  const categories = await ddb.send(new QueryCommand({
    TableName: tableName, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': `SET#${setId}`, ':prefix': 'CATEGORY#' }, ConsistentRead: true,
  }));
  if (categories.LastEvaluatedKey) throw new SavedBoardError('This board is too large for automatic hosting.', 400);
  return {
    source: { setId, title, board: savedBoardCategories(setId, (categories.Items ?? []).map(item => item.category)) },
    tableName, userId, categoryRevision,
  };
}
