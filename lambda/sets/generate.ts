import { jevFromEnvironment } from '../question-bank/jev';
import { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { randomInt } from 'crypto';
import { Category, Question } from '../shared/types';
import { auditAndRepair, AuditItem } from '../question-bank/board-audit';
import { BedrockModelClient, ModelClient, SeedProfile } from '../question-bank/bedrock';
import { BankCategory, BoardShortageError, categoryNameKey, generateCategory, GeneratedCategory } from '../question-bank/generate';
import { GeneratedQuestion, generateGroundedQuestions, GroundedResult } from '../question-bank/grounded';
import { consumeGenerationQuota, RateLimitError } from '../question-bank/limits';
import { prepareBoard } from '../question-bank/prepare-board';
import { questionFingerprint } from '../question-bank/records';
import { SeedMapper } from '../question-bank/seed-mapper';
import { Candidate, Difficulty, DIFFICULTIES, QUESTION_VALUES, QuestionShortageError, QuestionValue } from '../question-bank/selection';
import { BankUnavailableError } from '../question-bank/store';
import { activeBankConditionCheck, S3IndexStore, TopicBank } from '../question-bank/topic-bank';
import { Wikipedia, WikipediaUnavailableError } from '../question-bank/wikipedia';

const NEW_CATEGORY_PROBE_LIMIT = 20;
const CATEGORY_READ_CONCURRENCY = 4;
const MAX_NAME_LENGTH = 80;
const MAX_EXAMPLES = 4;
const AUDIT_DEADLINE_MS = 24_000;

export interface GenerateDeps {
  db: DynamoDBDocumentClient;
  setsTable: string;
  bankTable: string;
  bank: TopicBank;
  mapper: SeedMapper;
  model: ModelClient;
  wikipedia: Wikipedia;
  grounded: boolean;
  limits: { perUser: number; global: number };
}

function response(statusCode: number, message: unknown): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message) };
}

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function bankQuestion(candidate: Candidate, bankVersion: string): Question {
  const source = candidate.question;
  return {
    value: candidate.value, clue: source.clue, answer: source.answer,
    bankOrigin: { bankVersion, questionId: source.id, revision: source.revision, aliases: [...source.aliases] },
  };
}

function groundedQuestion(question: GeneratedQuestion): Question {
  return {
    value: question.value, clue: question.clue, answer: question.answer,
    bankOrigin: {
      bankVersion: 'generated', questionId: question.id, revision: question.revision, aliases: [],
      generated: { sourceTitle: question.sourceTitle, sourceUrl: question.sourceUrl },
    },
  };
}

function withOrigins(generated: GeneratedCategory, bankVersion: string): Category {
  const selected = new Map(generated.selected.map(candidate => [candidate.value, candidate]));
  return {
    ...generated.category,
    questions: generated.category.questions.map(question => {
      const source = selected.get(question.value);
      return source ? bankQuestion(source, bankVersion) : question;
    }),
  };
}

type Source =
  | { kind: 'bank'; candidate: Candidate }
  | { kind: 'grounded'; question: GeneratedQuestion }
  | { kind: 'existing' };

/** A board clue under audit, carrying where it came from so a swap keeps its provenance. */
type Slot = AuditItem & { source: Source };

interface GenerateBody {
  name?: string;
  difficulty: Difficulty;
}

function parseBody(body: string | undefined, isBase64Encoded: boolean): GenerateBody | null {
  if (!body) return { difficulty: 'party' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { name, difficulty } = parsed as { name?: unknown; difficulty?: unknown };
  if (difficulty !== undefined && !DIFFICULTIES.includes(difficulty as Difficulty)) return null;
  const result: GenerateBody = { difficulty: (difficulty as Difficulty | undefined) ?? 'party' };
  if (name === undefined) return result;
  if (typeof name !== 'string') return null;
  const trimmed = name.replace(/\s+/g, ' ').trim();
  if (!trimmed) return result;
  return trimmed.length > MAX_NAME_LENGTH || !slugify(trimmed) ? null : { ...result, name: trimmed };
}

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function createGenerateHandler(deps: GenerateDeps) {
  const { db, setsTable, bankTable, bank, mapper } = deps;

  const usageUpdates = (selected: readonly Candidate[], userId: string, timestamp: number) =>
    selected.flatMap(candidate => ['GLOBAL', `USER#${userId}`].map(sk => ({
      Update: {
        TableName: bankTable, Key: { PK: `QUESTION#${candidate.question.id}`, SK: sk },
        UpdateExpression: 'SET lastUsedAt = :now',
        ConditionExpression: 'attribute_not_exists(lastUsedAt) OR lastUsedAt <= :now',
        ExpressionAttributeValues: { ':now': timestamp },
      },
    })));

  const ownerUpdate = (ownerKey: Record<string, string>, revision: number) => ({
    Update: {
      TableName: setsTable, Key: ownerKey,
      ConditionExpression: revision === 0
        ? 'attribute_exists(PK) AND (categoryRevision = :revision OR attribute_not_exists(categoryRevision))'
        : 'attribute_exists(PK) AND categoryRevision = :revision',
      UpdateExpression: 'SET categoryRevision = :next',
      ExpressionAttributeValues: { ':revision': revision, ':next': revision + 1 },
    },
  });

  /** Writes Wikipedia-grounded questions when enabled; failures leave the values to the bank. */
  async function grounded(
    name: string, profile: SeedProfile, values: QuestionValue[], avoidAnswers: string[], difficulty: Difficulty,
    problems: string[],
  ): Promise<GroundedResult> {
    if (!deps.grounded || !values.length) return { selected: [], reserves: [] };
    try {
      const result = await generateGroundedQuestions(deps.model, deps.wikipedia, { name, profile }, values,
        { forbiddenAnswers: avoidAnswers, difficulty });
      if (result.empty) problems.push(`grounded-${result.empty}`);
      return result;
    } catch (error) {
      problems.push(error instanceof WikipediaUnavailableError ? 'wikipedia-unavailable' : 'grounded-failed');
      console.warn('Grounded generation failed', { error: error instanceof Error ? error.message : error });
      return { selected: [], reserves: [] };
    }
  }

  async function randomCategory(existing: readonly Category[], userId: string, excludedIds: ReadonlySet<string>) {
    const available = shuffle((await bank.categories()).filter((category: BankCategory) => !existing.some(item =>
      item.slug === category.slug || categoryNameKey(item.name) === categoryNameKey(category.name))));
    let generated: GeneratedCategory | undefined;
    const sampled = available.slice(0, NEW_CATEGORY_PROBE_LIMIT);
    for (let offset = 0; offset < sampled.length; offset += CATEGORY_READ_CONCURRENCY) {
      const results = await Promise.all(sampled.slice(offset, offset + CATEGORY_READ_CONCURRENCY).map(async category => {
        try {
          return generateCategory(category, await bank.candidates(category, QUESTION_VALUES, userId), { excludedIds });
        } catch (error) {
          if (error instanceof QuestionShortageError) return undefined;
          throw error;
        }
      }));
      for (const candidate of results) {
        if (!candidate) continue;
        const repeats = candidate.selected.filter(item => item.participantLastUsedAt !== undefined).length;
        const previous = generated?.selected.filter(item => item.participantLastUsedAt !== undefined).length;
        if (previous === undefined || repeats < previous) generated = candidate;
      }
      if (generated && !generated.repeatedParticipantHistory) break;
    }
    if (!generated) throw new QuestionShortageError([...QUESTION_VALUES]);
    return generated;
  }

  return async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
    const userId = event.requestContext.authorizer.jwt.claims.sub;
    const setId = event.pathParameters?.setId;
    const slug = event.pathParameters?.slug;
    if (typeof userId !== 'string' || !setId) return response(400, { message: 'Invalid request.' });
    const isBoard = event.rawPath.endsWith('/generate-board');
    const body = parseBody(event.body, event.isBase64Encoded);
    if (body === null) return response(400, { message: `Category names can be up to ${MAX_NAME_LENGTH} characters.` });
    const requestedName = slug || isBoard ? undefined : body.name;
    const { difficulty } = body;
    const ownerKey = { PK: `USER#${userId}`, SK: `SET#${setId}` };
    const owner = await db.send(new GetCommand({ TableName: setsTable, Key: ownerKey, ConsistentRead: true }));
    if (!owner.Item) return response(404, { message: 'Set not found.' });
    const revision = owner.Item.categoryRevision ?? 0;
    if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
      console.error('Invalid set category revision', { setId });
      return response(500, { message: 'Could not generate questions. Please try again.' });
    }

    const existing: Category[] = [];
    let next: Record<string, unknown> | undefined;
    do {
      const page = await db.send(new QueryCommand({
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
      if (isBoard) {
        if (existing.length) return response(409, { message: 'Generate a full board only in an empty set.' });
        const { board, bankVersion } = await prepareBoard(bank, [userId], randomInt, { difficulty });
        const categories = board.categories.map(category => withOrigins(category, bankVersion));
        await db.send(new TransactWriteCommand({
          TransactItems: [
            ownerUpdate(ownerKey, revision),
            { ConditionCheck: activeBankConditionCheck(bankTable, bankVersion) },
            ...categories.map(category => ({ Put: {
              TableName: setsTable,
              Item: { PK: `SET#${setId}`, SK: `CATEGORY#${category.slug}`, category },
              ConditionExpression: 'attribute_not_exists(PK)',
            } })),
            ...usageUpdates(board.categories.flatMap(category => category.selected), userId, Date.now()),
          ],
        }));
        return response(200, { categories, repeatedParticipantHistory: board.repeatedParticipantHistory });
      }

      let saved: Category;
      let selected: Candidate[];
      let bankVersion: string;
      let missing: QuestionValue[] = [];
      let generatedCount = 0;
      let repeatedParticipantHistory = false;
      let responseExtras: Record<string, unknown> = {};
      if (current || requestedName) {
        const name = current?.name ?? requestedName!;
        if (!current && existing.some(item => item.slug === slugify(name) || categoryNameKey(item.name) === categoryNameKey(name))) {
          return response(409, { message: 'This set already has a category with that name.' });
        }
        const values = current
          ? QUESTION_VALUES.filter(value => {
            const question = current.questions.find(item => item.value === value);
            return !question || (!question.clue.trim() && !question.answer.trim());
          })
          : [...QUESTION_VALUES];
        if (!values.length) return response(400, { message: 'This category has no completely empty slots.' });
        await consumeGenerationQuota(db, bankTable, userId, deps.limits);
        const started = Date.now();
        const kept = current?.questions.filter(question => !values.includes(question.value)) ?? [];
        const examples = kept.filter(question => question.clue.trim() && question.answer.trim())
          .slice(0, MAX_EXAMPLES).map(question => ({ clue: question.clue, answer: question.answer }));
        const { profile } = await mapper.profile(name, examples);
        const interpretation = profile.description;
        if (profile.kind === 'wordplay') {
          return response(422, {
            reason: 'wordplay', interpretation,
            message: 'Wordplay categories (rhymes, letters, anagrams) can\'t be generated yet. Write these clues yourself, or try a subject name.',
            suggestions: [],
          });
        }
        const problems: string[] = [];
        const keptAnswers = kept.map(question => question.answer).filter(answer => answer.trim());
        const request = { name, values, userIds: [userId], excludedIds, examples, orderByDifficulty: !current, difficulty };
        // Recent topics are beyond the 2017-era bank, so modern categories write from Wikipedia first.
        const modern = !!profile.modern;
        let mapped;
        let written: GroundedResult;
        if (modern) {
          [mapped, written] = await Promise.all([
            mapper.map(request), grounded(name, profile, values, keptAnswers, difficulty, problems),
          ]);
        } else {
          mapped = await mapper.map(request);
          written = await grounded(name, profile, mapped.missing,
            [...keptAnswers, ...mapped.selected.map(item => item.question.answer)], difficulty, problems);
        }
        const group = current?.slug ?? slugify(name);
        const writtenValues = new Set(written.selected.map(question => question.value));
        const fromBank = mapped.selected.filter(item => !writtenValues.has(item.value));
        const slots: Slot[] = [
          ...written.selected.map((question): Slot => ({
            key: `${group}:${question.value}`, group, value: question.value, clue: question.clue, answer: question.answer,
            sourced: true, source: { kind: 'grounded', question },
          })),
          ...fromBank.map((candidate): Slot => ({
            key: `${group}:${candidate.value}`, group, value: candidate.value, clue: candidate.question.clue,
            answer: candidate.question.answer, aliases: candidate.question.aliases, source: { kind: 'bank', candidate },
          })),
        ];
        const reservePool: Slot[] = [
          ...written.reserves.map((question): Slot => ({
            key: '', group, value: question.value, clue: question.clue, answer: question.answer,
            sourced: true, source: { kind: 'grounded', question },
          })),
          ...[...mapped.selected.filter(item => writtenValues.has(item.value)), ...mapped.reserves].map((candidate): Slot => ({
            key: '', group, value: candidate.value, clue: candidate.question.clue, answer: candidate.question.answer,
            aliases: candidate.question.aliases, source: { kind: 'bank', candidate },
          })),
        ];
        const reserves = new Map(slots.map(slot => [slot.key, [...reservePool]
          .sort((a, b) => Math.abs(a.value - slot.value) - Math.abs(b.value - slot.value))
          .map(reserve => ({ ...reserve, value: slot.value }))]));
        const locked: Slot[] = [
          ...kept.filter(question => question.clue.trim() && question.answer.trim()).map((question): Slot => ({
            key: `${group}:${question.value}`, group, value: question.value, clue: question.clue, answer: question.answer,
            aliases: question.bankOrigin?.aliases, locked: true, source: { kind: 'existing' },
          })),
          ...existing.filter(category => category.slug !== group).flatMap(category => category.questions
            .filter(question => question.clue.trim() && question.answer.trim())
            .map((question): Slot => ({
              key: `${category.slug}:${question.value}`, group: category.slug, value: question.value, clue: question.clue,
              answer: question.answer, aliases: question.bankOrigin?.aliases, locked: true, source: { kind: 'existing' },
            }))),
        ];
        // Stay inside the 29 s Lambda/API limit: the model audit only gets the time that is left.
        const auditBudget = Math.min(8000, AUDIT_DEADLINE_MS - (Date.now() - started));
        const audit = await auditAndRepair([...locked, ...slots], reserves, {
          model: auditBudget >= 2000 ? deps.model : undefined, modelTimeoutMs: auditBudget, onUnresolved: 'drop',
          meanings: new Map([[group, `${name}: ${interpretation}`], ...existing.filter(category => category.slug !== group)
            .map(category => [category.slug, category.name] as [string, string])]),
        });
        const final = audit.items.filter(item => !item.locked);
        selected = final.flatMap(item => item.source.kind === 'bank' ? [{ ...item.source.candidate, value: item.value as QuestionValue }] : []);
        const groundedFinal = final.flatMap(item => item.source.kind === 'grounded'
          ? [{ ...item.source.question, value: item.value as QuestionValue }] : []);
        const filledValues = new Set(final.map(item => item.value));
        missing = values.filter(value => !filledValues.has(value));
        console.log(JSON.stringify({
          type: 'generation_outcome', name, scope: profile.scope, modern, entity: profile.entityTitle ?? null,
          bank: selected.length, grounded: groundedFinal.length, missing: missing.length, problems,
          auditFlags: audit.flags.map(flag => ({ reason: flag.reason, key: flag.key, other: flag.other })),
          swapped: audit.swapped, modelAudit: audit.modelChecked, latencyMs: Date.now() - started,
        }));
        if (missing.length === values.length) {
          if (problems.includes('wikipedia-unavailable') && !mapped.selected.length) {
            return response(503, {
              reason: 'source-unavailable', interpretation,
              message: 'Our fact source (Wikipedia) is not responding right now. Try again in a minute.',
            });
          }
          return response(422, {
            reason: 'no-questions', interpretation,
            message: `We read "${name}" as: ${interpretation} We couldn't find enough good questions for that. ` +
              'Try a more specific name, or add a hint in parentheses, like "Katseye (K-pop girl group)".',
            suggestions: mapped.suggestions,
          });
        }
        bankVersion = mapped.bankVersion;
        generatedCount = groundedFinal.length;
        repeatedParticipantHistory = selected.some(item => item.participantLastUsedAt !== undefined);
        saved = {
          name, slug: group,
          questions: [...kept, ...selected.map(item => bankQuestion(item, bankVersion)), ...groundedFinal.map(groundedQuestion)]
            .sort((a, b) => a.value - b.value),
        };
        responseExtras = { interpretation };
      } else {
        const result = await randomCategory(existing, userId, excludedIds);
        bankVersion = result.selected[0]?.categoryId.split('#')[0] ?? '';
        if (!bankVersion) throw new Error('Generated questions have no bank version');
        selected = result.selected;
        repeatedParticipantHistory = result.repeatedParticipantHistory;
        saved = withOrigins(result, bankVersion);
      }

      await db.send(new TransactWriteCommand({
        TransactItems: [
          ownerUpdate(ownerKey, revision),
          ...(selected.length ? [{ ConditionCheck: activeBankConditionCheck(bankTable, bankVersion) }] : []),
          { Put: {
            TableName: setsTable, Item: { PK: `SET#${setId}`, SK: `CATEGORY#${saved.slug}`, category: saved },
            ConditionExpression: current ? 'category = :original' : 'attribute_not_exists(PK)',
            ...(current ? { ExpressionAttributeValues: { ':original': current } } : {}),
          } },
          ...usageUpdates(selected, userId, Date.now()),
        ],
      }));
      return response(200, {
        category: saved, missingValues: missing, generatedCount, repeatedParticipantHistory, ...responseExtras,
      });
    } catch (error) {
      if (error instanceof RateLimitError) return response(429, { message: error.message });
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
  };
}

let defaultHandler: ReturnType<typeof createGenerateHandler> | undefined;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  if (!defaultHandler) {
    const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const bankTable = process.env.QUESTION_BANK_TABLE!;
    const model = new BedrockModelClient(new BedrockRuntimeClient({}),
      process.env.TEXT_MODEL_ID ?? 'us.amazon.nova-2-lite-v1:0', process.env.EMBEDDING_MODEL_ID ?? 'amazon.titan-embed-text-v2:0',
      jevFromEnvironment());
    const bank = new TopicBank(db, bankTable, new S3IndexStore(new S3Client({}), process.env.INDEX_BUCKET!), { auditModel: model });
    const wikipedia = new Wikipedia(fetch);
    defaultHandler = createGenerateHandler({
      db, setsTable: process.env.SETS_TABLE!, bankTable, bank, model,
      mapper: new SeedMapper(bank, model, db, bankTable, { wikipedia }),
      wikipedia, grounded: process.env.GROUNDED_GENERATION === 'on',
      limits: {
        perUser: positiveInt(process.env.GENERATION_USER_DAILY_LIMIT, 30),
        global: positiveInt(process.env.GENERATION_GLOBAL_DAILY_LIMIT, 3000),
      },
    });
  }
  return defaultHandler(event);
}
