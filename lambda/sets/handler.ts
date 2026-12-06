/**
 * HTTP API handler — CRUD for game sets & categories/questions.
 *
 * Routes (all require Cognito JWT auth; userId extracted from authorizer claims):
 *   POST   /sets                               Create a new game set
 *   GET    /sets                               List sets for the authenticated user
 *   GET    /sets/{setId}                       Get a single set (with categories)
 *   PUT    /sets/{setId}                       Update set title
 *   DELETE /sets/{setId}                       Delete a set and all its categories
 *
 *   POST   /sets/{setId}/categories            Add a category
 *   PUT    /sets/{setId}/categories/{slug}     Update a category's name / questions
 *   DELETE /sets/{setId}/categories/{slug}     Delete a category
 */

import { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, PutCommand, GetCommand, QueryCommand, DeleteCommand, UpdateCommand } from '../shared/db';
import { Category } from '../shared/types';

const TABLE = process.env.SETS_TABLE!;
const MAX_HINT_LENGTH = 200;

function categoryFromClient(body: Category, previous?: Category): Category | undefined {
  if (!body || typeof body !== 'object' || !Array.isArray(body.questions) ||
      typeof body.name !== 'string' || typeof body.slug !== 'string' ||
      body.questions.some(question => !question || typeof question !== 'object' ||
        typeof question.clue !== 'string' || typeof question.answer !== 'string' ||
        ![100, 200, 300, 400, 500].includes(question.value)) ||
      new Set(body.questions.map(question => question.value)).size !== body.questions.length ||
      (body.hint !== undefined && (typeof body.hint !== 'string' || body.hint.length > MAX_HINT_LENGTH))) return undefined;
  const hint = body.hint?.replace(/\s+/g, ' ').trim();
  return {
    name: body.name, slug: body.slug, ...(hint ? { hint } : {}),
    questions: body.questions.map(question => {
      const old = previous?.questions.find(item => item.value === question.value);
      return {
        value: question.value, clue: question.clue, answer: question.answer,
        ...(old?.bankOrigin && old.clue === question.clue && old.answer === question.answer
          ? { bankOrigin: old.bankOrigin } : {}),
      };
    }),
  };
}

async function setExists(userId: string, setId: string): Promise<boolean> {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE, Key: { PK: `USER#${userId}`, SK: `SET#${setId}` }, ConsistentRead: true,
  }));
  return !!result.Item;
}

function ownerCheck(userId: string, setId: string) {
  return {
    Update: {
      TableName: TABLE, Key: { PK: `USER#${userId}`, SK: `SET#${setId}` },
      ConditionExpression: 'attribute_exists(PK)',
      UpdateExpression: 'SET categoryRevision = if_not_exists(categoryRevision, :zero) + :one',
      ExpressionAttributeValues: { ':zero': 0, ':one': 1 },
    },
  };
}

const ok = (body: unknown, status = 200): APIGatewayProxyResultV2 => ({
  statusCode: status,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const err = (message: string, status = 400): APIGatewayProxyResultV2 => ({
  statusCode: status,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message }),
});

export const handler = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer
): Promise<APIGatewayProxyResultV2> => {
  const userId = event.requestContext.authorizer.jwt.claims['sub'] as string;
  const method = event.requestContext.http.method;
  const rawPath = event.rawPath; // e.g. /sets, /sets/abc123, /sets/abc123/categories/fun

  // ── POST /sets ────────────────────────────────────────────────────────────
  if (method === 'POST' && /^\/sets$/.test(rawPath)) {
    const body = JSON.parse(event.body ?? '{}');
    if (!body.title?.trim()) return err('title is required');
    const setId = randomUUID();
    const now = new Date().toISOString();
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `USER#${userId}`,
        SK: `SET#${setId}`,
        setId,
        title: body.title.trim(),
        createdAt: now,
        updatedAt: now,
      },
    }));
    return ok({ setId, title: body.title.trim(), createdAt: now, updatedAt: now }, 201);
  }

  // ── GET /sets ─────────────────────────────────────────────────────────────
  if (method === 'GET' && /^\/sets$/.test(rawPath)) {
    const result = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':skPrefix': 'SET#' },
    }));
    const sets = result.Items ?? [];

    // Fetch categories for all sets in parallel to compute completeness
    const QUESTION_VALUES = [100, 200, 300, 400, 500];
    const catsResults = await Promise.all(
      sets.map((s: Record<string, unknown>) =>
        ddb.send(new QueryCommand({
          TableName: TABLE,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
          ExpressionAttributeValues: { ':pk': `SET#${s['setId']}`, ':skPrefix': 'CATEGORY#' },
        }))
      )
    );

    const enriched = sets.map((s: Record<string, unknown>, i: number) => {
      const categories = (catsResults[i].Items ?? []).map((item: Record<string, unknown>) => item['category'] as Category);
      const isComplete =
        categories.length > 0 &&
        categories.every((cat: Category) =>
          QUESTION_VALUES.every((val) => {
            const q = cat.questions.find((q) => q.value === val);
            return q && q.clue.trim() && q.answer.trim();
          })
        );
      return { ...s, isComplete };
    });

    return ok(enriched);
  }

  // ── GET /sets/{setId} ─────────────────────────────────────────────────────
  const setMatch = rawPath.match(/^\/sets\/([^/]+)$/);
  if (method === 'GET' && setMatch) {
    const setId = setMatch[1];
    const [metaResult, catsResult] = await Promise.all([
      ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `USER#${userId}`, SK: `SET#${setId}` } })),
      ddb.send(new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
        ExpressionAttributeValues: { ':pk': `SET#${setId}`, ':skPrefix': 'CATEGORY#' },
      })),
    ]);
    if (!metaResult.Item) return err('Set not found', 404);
    return ok({ ...metaResult.Item, categories: (catsResult.Items ?? []).map((i: Record<string, unknown>) => i['category']) });
  }

  // ── PUT /sets/{setId} ─────────────────────────────────────────────────────
  if (method === 'PUT' && setMatch) {
    const setId = setMatch[1];
    const body = JSON.parse(event.body ?? '{}');
    if (!body.title?.trim()) return err('title is required');
    const now = new Date().toISOString();
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `USER#${userId}`, SK: `SET#${setId}` },
      UpdateExpression: 'SET title = :t, updatedAt = :u',
      ExpressionAttributeValues: { ':t': body.title.trim(), ':u': now },
      ConditionExpression: 'attribute_exists(PK)',
    }));
    return ok({ setId, title: body.title.trim(), updatedAt: now });
  }

  // ── DELETE /sets/{setId} ──────────────────────────────────────────────────
  if (method === 'DELETE' && setMatch) {
    const setId = setMatch[1];
    if (!await setExists(userId, setId)) return err('Set not found', 404);
    // Delete metadata row
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { PK: `USER#${userId}`, SK: `SET#${setId}` } }));
    // Delete all category rows
    const cats = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: { ':pk': `SET#${setId}`, ':skPrefix': 'CATEGORY#' },
    }));
    await Promise.all((cats.Items ?? []).map((item: Record<string, unknown>) =>
      ddb.send(new DeleteCommand({ TableName: TABLE, Key: { PK: item['PK'] as string, SK: item['SK'] as string } }))
    ));
    return ok({ deleted: true });
  }

  // ── POST /sets/{setId}/categories ─────────────────────────────────────────
  const catListMatch = rawPath.match(/^\/sets\/([^/]+)\/categories$/);
  if (method === 'POST' && catListMatch) {
    const setId = catListMatch[1];
    if (!await setExists(userId, setId)) return err('Set not found', 404);
    const body = categoryFromClient(JSON.parse(event.body ?? '{}') as Category);
    if (!body || !body.name.trim() || !body.slug.trim()) return err('Valid name, slug and questions are required');
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          ownerCheck(userId, setId),
          { Put: {
            TableName: TABLE, Item: { PK: `SET#${setId}`, SK: `CATEGORY#${body.slug}`, category: body },
            ConditionExpression: 'attribute_not_exists(PK)',
          } },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === 'TransactionCanceledException') {
        console.warn('Category creation transaction cancelled', { setId, slug: body.slug, error: error.message });
        return err('The category already exists or could not be saved. Refresh and retry.', 409);
      }
      throw error;
    }
    return ok(body, 201);
  }

  // ── PUT /sets/{setId}/categories/{slug} ───────────────────────────────────
  const catMatch = rawPath.match(/^\/sets\/([^/]+)\/categories\/([^/]+)$/);
  if (method === 'PUT' && catMatch) {
    const [, setId, slug] = catMatch;
    if (!await setExists(userId, setId)) return err('Set not found', 404);
    const { expectedCategory, ...input } = JSON.parse(event.body ?? '{}') as Category & { expectedCategory?: Category };
    const current = await ddb.send(new GetCommand({
      TableName: TABLE, Key: { PK: `SET#${setId}`, SK: `CATEGORY#${slug}` }, ConsistentRead: true,
    }));
    if (!current.Item) return err('Category not found', 404);
    const previous = current.Item.category as Category;
    if (expectedCategory !== undefined && !isDeepStrictEqual(expectedCategory, previous)) {
      return err('The category changed or could not be saved. Refresh and retry.', 409);
    }
    const body = categoryFromClient(input, previous);
    if (!body || !body.name.trim() || body.slug !== slug) return err('Valid name, slug and questions are required');
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          ownerCheck(userId, setId),
          { Put: {
            TableName: TABLE, Item: { PK: `SET#${setId}`, SK: `CATEGORY#${slug}`, category: body },
            ConditionExpression: 'category = :original',
            ExpressionAttributeValues: { ':original': previous },
          } },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === 'TransactionCanceledException') {
        console.warn('Category update transaction cancelled', { setId, slug, error: error.message });
        return err('The category changed or could not be saved. Refresh and retry.', 409);
      }
      throw error;
    }
    return ok(body);
  }

  // ── DELETE /sets/{setId}/categories/{slug} ────────────────────────────────
  if (method === 'DELETE' && catMatch) {
    const [, setId, slug] = catMatch;
    if (!await setExists(userId, setId)) return err('Set not found', 404);
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        ownerCheck(userId, setId),
        { Delete: { TableName: TABLE, Key: { PK: `SET#${setId}`, SK: `CATEGORY#${slug}` } } },
      ],
    }));
    return ok({ deleted: true });
  }

  return err('Not found', 404);
};
