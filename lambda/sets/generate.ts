import { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomInt } from 'crypto';
import { Category } from '../shared/types';
import { closestCategoryForSeed } from '../question-bank/category-match';
import { fillEmptyCategorySlots } from '../question-bank/fill-category';
import { BoardShortageError, categoryNameKey, generateCategory, GeneratedCategory } from '../question-bank/generate';
import { prepareBoard } from '../question-bank/prepare-board';
import { questionFingerprint } from '../question-bank/records';
import { QUESTION_VALUES, QuestionShortageError } from '../question-bank/selection';
import { BankUnavailableError, QuestionBank } from '../question-bank/store';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const setsTable = process.env.SETS_TABLE!;
const bankTable = process.env.QUESTION_BANK_TABLE!;
const bank = new QuestionBank(ddb, bankTable);
const MATCHING_CATEGORY_LIMIT = 8;
const NEW_CATEGORY_PROBE_LIMIT = 20;
const CATEGORY_READ_CONCURRENCY = 4;

function response(statusCode: number, message: unknown): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message) };
}

function withOrigins(generated: GeneratedCategory, bankVersion: string): Category {
  const selected = new Map(generated.selected.map(candidate => [candidate.value, candidate.question]));
  return {
    ...generated.category,
    questions: generated.category.questions.map(question => {
      const source = selected.get(question.value);
      return source ? { ...question, bankOrigin: {
        bankVersion, questionId: source.id, revision: source.revision, aliases: [...source.aliases],
      } } : question;
    }),
  };
}

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  const userId = event.requestContext.authorizer.jwt.claims.sub;
  const setId = event.pathParameters?.setId;
  const slug = event.pathParameters?.slug;
  if (typeof userId !== 'string' || !setId) return response(400, { message: 'Invalid request.' });
  const ownerKey = { PK: `USER#${userId}`, SK: `SET#${setId}` };
  const owner = await ddb.send(new GetCommand({ TableName: setsTable, Key: ownerKey, ConsistentRead: true }));
  if (!owner.Item) return response(404, { message: 'Set not found.' });
  const revision = owner.Item.categoryRevision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    console.error('Invalid set category revision', { setId });
    return response(500, { message: 'Could not generate questions. Please try again.' });
  }

  const existing: Category[] = [];
  let next: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: setsTable, ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `SET#${setId}`, ':prefix': 'CATEGORY#' },
      ExclusiveStartKey: next,
    }));
    existing.push(...(page.Items ?? []).map(item => item.category as Category));
    next = page.LastEvaluatedKey;
  } while (next);
  const current = slug ? existing.find(category => category.slug === slug) : undefined;
  if (slug && !current) return response(404, { message: 'Category not found.' });
  const excludedIds = new Set(existing.flatMap(category => category.questions
    .filter(question => question.clue.trim() && question.answer.trim())
    .map(question => questionFingerprint(question.clue, question.answer))));
  try {
    if (event.rawPath.endsWith('/generate-board')) {
      if (existing.length) return response(409, { message: 'Generate a full board only in an empty set.' });
      const { board, bankVersion } = await prepareBoard(bank, [userId]);
      const categories = board.categories.map(category => withOrigins(category, bankVersion));
      const timestamp = Date.now();
      const selected = board.categories.flatMap(category => category.selected);
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Update: {
            TableName: setsTable, Key: ownerKey,
            ConditionExpression: revision === 0
              ? 'attribute_exists(PK) AND (categoryRevision = :revision OR attribute_not_exists(categoryRevision))'
              : 'attribute_exists(PK) AND categoryRevision = :revision',
            UpdateExpression: 'SET categoryRevision = :next',
            ExpressionAttributeValues: { ':revision': revision, ':next': revision + 1 },
          } },
          { ConditionCheck: {
            TableName: bankTable, Key: { PK: 'BANK', SK: 'ACTIVE' },
            ConditionExpression: '#status = :ready AND #version = :version AND contains(clearedSources, :trivia) AND contains(clearedSources, :search) AND contains(clearedSources, :quasar)',
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: { ':ready': 'ready', ':version': bankVersion, ':trivia': 'triviaqa', ':search': 'searchqa', ':quasar': 'quasar-t' },
          } },
          ...categories.map(category => ({ Put: {
            TableName: setsTable,
            Item: { PK: `SET#${setId}`, SK: `CATEGORY#${category.slug}`, category },
            ConditionExpression: 'attribute_not_exists(PK)',
          } })),
          ...selected.flatMap(candidate => ['GLOBAL', `USER#${userId}`].map(sk => ({
            Update: {
              TableName: bankTable, Key: { PK: `QUESTION#${candidate.question.id}`, SK: sk },
              UpdateExpression: 'SET lastUsedAt = :now',
              ConditionExpression: 'attribute_not_exists(lastUsedAt) OR lastUsedAt <= :now',
              ExpressionAttributeValues: { ':now': timestamp },
            },
          }))),
        ],
      }));
      return response(200, { categories, repeatedParticipantHistory: board.repeatedParticipantHistory });
    }
    const catalog = await bank.categories();
    let result: GeneratedCategory;
    let matchedName: string;
    let matchScore: number | undefined;
    if (current) {
      const empty = QUESTION_VALUES.filter(value => {
        const question = current.questions.find(item => item.value === value);
        return !question || (!question.clue.trim() && !question.answer.trim());
      });
      if (!empty.length) return response(400, { message: 'This category has no completely empty slots.' });
      const match = closestCategoryForSeed(current.name, catalog);
      if (!match) {
        return response(422, { message: 'No matching question bank category is available for this category.' });
      }
      const bankCategory = catalog.find(category => category.id === match.id);
      if (!bankCategory) throw new Error('Matched question bank category not found');
      const matching = catalog.filter(category => categoryNameKey(category.name) === categoryNameKey(match.name));
      for (let i = matching.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [matching[i], matching[j]] = [matching[j], matching[i]];
      }
      const sampled = matching.slice(0, MATCHING_CATEGORY_LIMIT);
      const candidates = [];
      for (let offset = 0; offset < sampled.length; offset += CATEGORY_READ_CONCURRENCY) {
        const batch = sampled.slice(offset, offset + CATEGORY_READ_CONCURRENCY);
        const results = await Promise.all(batch.map(async category => {
          if (category.id.split('#')[0] !== match.id.split('#')[0]) throw new Error('Mixed question bank versions');
          const found = await bank.candidates(category, empty, userId);
          if (found.some(candidate => candidate.categoryId !== category.id)) {
            throw new Error('Question bank returned a mismatched category');
          }
          return found.map(candidate => ({ ...candidate, categoryId: match.id }));
        }));
        candidates.push(...results.flat());
      }
      result = fillEmptyCategorySlots(current, match.id, candidates, { excludedIds });
      matchedName = match.name;
      matchScore = match.score;
    } else {
      const available = catalog.filter(category => !existing.some(item =>
        item.slug === category.slug || categoryNameKey(item.name) === categoryNameKey(category.name)));
      for (let i = available.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [available[i], available[j]] = [available[j], available[i]];
      }
      let generated: GeneratedCategory | undefined;
      const sampled = available.slice(0, NEW_CATEGORY_PROBE_LIMIT);
      for (let offset = 0; offset < sampled.length; offset += CATEGORY_READ_CONCURRENCY) {
        const batch = sampled.slice(offset, offset + CATEGORY_READ_CONCURRENCY);
        const results = await Promise.all(batch.map(async category => {
          const candidates = await bank.candidates(category, QUESTION_VALUES, userId);
          try {
            return generateCategory(category, candidates, { excludedIds });
          } catch (error) {
            if (error instanceof QuestionShortageError) return undefined;
            throw error;
          }
        }));
        for (const candidate of results) {
          if (!candidate) continue;
          const repeats = candidate.selected.filter(item => item.participantLastUsedAt !== undefined).length;
          const previousRepeats = generated?.selected.filter(item => item.participantLastUsedAt !== undefined).length;
          if (previousRepeats === undefined || repeats < previousRepeats) generated = candidate;
        }
        if (generated && !generated.repeatedParticipantHistory) break;
      }
      if (!generated) throw new QuestionShortageError([...QUESTION_VALUES]);
      result = generated;
      matchedName = result.category.name;
    }

    const timestamp = Date.now();
    const categoryKey = { PK: `SET#${setId}`, SK: `CATEGORY#${result.category.slug}` };
    const bankVersion = result.selected[0]?.categoryId.split('#')[0];
    if (!bankVersion) throw new Error('Generated questions have no bank version');
    const savedCategory = withOrigins(result, bankVersion);
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        { Update: {
          TableName: setsTable, Key: ownerKey,
          ConditionExpression: revision === 0
            ? 'attribute_exists(PK) AND (categoryRevision = :revision OR attribute_not_exists(categoryRevision))'
            : 'attribute_exists(PK) AND categoryRevision = :revision',
          UpdateExpression: 'SET categoryRevision = :next',
          ExpressionAttributeValues: { ':revision': revision, ':next': revision + 1 },
        } },
        { ConditionCheck: {
          TableName: bankTable, Key: { PK: 'BANK', SK: 'ACTIVE' },
          ConditionExpression: '#status = :ready AND #version = :version AND contains(clearedSources, :trivia) AND contains(clearedSources, :search) AND contains(clearedSources, :quasar)',
          ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
          ExpressionAttributeValues: { ':ready': 'ready', ':version': bankVersion, ':trivia': 'triviaqa', ':search': 'searchqa', ':quasar': 'quasar-t' },
        } },
        { Put: {
          TableName: setsTable, Item: { ...categoryKey, category: savedCategory },
          ConditionExpression: current ? 'category = :original' : 'attribute_not_exists(PK)',
          ...(current ? { ExpressionAttributeValues: { ':original': current } } : {}),
        } },
        ...result.selected.flatMap(candidate => ['GLOBAL', `USER#${userId}`].map(sk => ({
          Update: {
            TableName: bankTable, Key: { PK: `QUESTION#${candidate.question.id}`, SK: sk },
            UpdateExpression: 'SET lastUsedAt = :now',
            ConditionExpression: 'attribute_not_exists(lastUsedAt) OR lastUsedAt <= :now',
            ExpressionAttributeValues: { ':now': timestamp },
          },
        }))),
      ],
    }));
    return response(200, {
      category: savedCategory, matchedCategory: matchedName, matchScore,
      repeatedParticipantHistory: result.repeatedParticipantHistory,
    });
  } catch (error) {
    if (error instanceof BankUnavailableError) return response(503, { message: error.message });
    if (error instanceof QuestionShortageError || error instanceof BoardShortageError) {
      return response(422, { message: 'Not enough suitable questions are available.' });
    }
    if (error instanceof Error && error.name === 'TransactionCanceledException') {
      console.warn('Generation transaction cancelled', { setId, error: error.message });
      return response(409, { message: 'The set changed or generation could not be saved. Refresh and retry.' });
    }
    console.error('Failed to generate saved-set content', { setId, error });
    return response(500, { message: 'Could not generate questions. Please try again.' });
  }
}
