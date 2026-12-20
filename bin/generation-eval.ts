#!/usr/bin/env node
/**
 * End-to-end generation eval against a deployed bank. Runs the real generate handler locally (seed
 * mapping, Wikipedia fallback and board audit) with all DynamoDB writes discarded, then asks an
 * independent judge model to review every category for off-topic clues, wrong or ambiguous answers
 * and clues that give away another clue's answer. Usage:
 *   npx ts-node bin/generation-eval.ts --bucket <index bucket> --table <question bank table>
 *     [--version <staged index version>] [--cases cases.json] [--boards 5] [--difficulty party|classic]
 *     [--judge us.anthropic.claude-sonnet-4-6] [--out eval.json]
 * Jev decisions are used when TYPESAFE_API_KEY is set, as in production; otherwise Nova makes them.
 */
import { readFileSync, writeFileSync } from 'fs';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { BedrockModelClient, extractJson } from '../lambda/question-bank/bedrock';
import { SeedMapper } from '../lambda/question-bank/seed-mapper';
import { ACTIVE_BANK_KEY, S3IndexStore, TopicBank } from '../lambda/question-bank/topic-bank';
import { INDEX_FORMAT } from '../lambda/question-bank/topic-index';
import { Wikipedia } from '../lambda/question-bank/wikipedia';
import { JevClient } from '../lambda/question-bank/jev';
import { createGenerateHandler } from '../lambda/sets/generate';

interface Clue { value: number; clue: string; answer: string }
interface Case { name: string; hint?: string; existing?: Clue[] }

const DEFAULT_CASES: Case[] = [
  // Failed in the 12/4 playtest.
  { name: 'Katseye' }, { name: 'TikTok Trends' }, { name: 'Urban Dictionary Terms' }, { name: 'The Hunger Games' },
  { name: 'Famous Quotes' }, { name: '2025' }, { name: 'K Pop' }, { name: 'Pop Culture' }, { name: "2010's Music" },
  // Modern and pop-culture names.
  { name: 'Taylor Swift' }, { name: 'Marvel Movies' }, { name: 'Internet Memes' }, { name: 'Gen Z Slang' },
  { name: 'Stranger Things' }, { name: 'Minecraft' }, { name: 'Pokémon' }, { name: 'Beyoncé' }, { name: 'The Office' },
  { name: 'Billie Eilish' }, { name: 'Streaming Shows' }, { name: 'Social Media Apps' }, { name: 'NBA Stars' },
  // Classic names, to catch regressions.
  { name: 'US Presidents' }, { name: 'World Capitals' }, { name: 'Greek Mythology' }, { name: 'Chemistry' },
  { name: 'Harry Potter' }, { name: '90s Movies' }, { name: 'Olympic Games' }, { name: 'Shakespeare' },
  // Fill: two clues already written, three to generate.
  { name: 'K Pop', existing: [
    { value: 100, clue: 'This BTS member, born Kim Nam-joon, is the group\'s leader', answer: 'RM' },
    { value: 300, clue: 'This BLACKPINK member released the 2024 hit "APT." with Bruno Mars', answer: 'Rosé' },
  ] },
  { name: 'Famous Quotes', existing: [
    { value: 200, clue: '"Ask not what your country can do for you" was said by this president', answer: 'John F. Kennedy' },
    { value: 400, clue: '"I think, therefore I am" comes from this French philosopher', answer: 'René Descartes' },
  ] },
];

const JUDGE_SYSTEM = `You review Jeopardy! categories for a party game played by adults in late 2026. Be strict.

For each clue decide:
- on_topic: would a typical player who typed this category name agree the clue is clearly about the subject they meant? Judge against the name's common modern meaning (for example a band name means the band, not the ordinary word; "Urban Dictionary Terms" means slang terms themselves). A clue that only shares a word with the category is off-topic.
- correct: is the given answer right for the clue? Mark false only when you are confident the answer or a stated detail is wrong. Facts after your training data may be true (it is late 2026), so a recent fact you cannot confirm is not wrong. If your note would admit the answer is right, mark true.
- ambiguous: could a well-informed player give a different answer that fits the clue just as well?

Then list "enemies": pairs of clue numbers where one clue's text reveals or strongly hints at another clue's answer, or both clues have the same answer. Sharing a theme is not an enemy. Consider all clues given, across categories.

Reply with JSON only:
{"clues":[{"n":1,"on_topic":true,"correct":true,"ambiguous":false,"note":""}],"enemies":[{"a":1,"b":2,"why":""}]}
Keep notes under 15 words and only fill them for problems.`;

interface Verdict { n: number; on_topic: boolean; correct: boolean; ambiguous: boolean; note?: string }
interface Judged { clues: Verdict[]; enemies: { a: number; b: number; why?: string }[] }

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const SETS_TABLE = 'EVAL_SETS';

/** Real reads against the bank; the sets table is simulated and every write is discarded. */
function sandbox(real: DynamoDBDocumentClient, bankTable: string, override: Record<string, unknown> | undefined) {
  let existing: { name: string; slug: string; questions: Clue[] }[] = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const kind = command.constructor.name;
      const table = command.input.TableName;
      if (table === SETS_TABLE) {
        if (kind === 'GetCommand') return { Item: { categoryRevision: 0 } };
        if (kind === 'QueryCommand') return { Items: existing.map(category => ({ category })) };
      }
      if (kind === 'GetCommand' && table === bankTable && override &&
          JSON.stringify(command.input.Key) === JSON.stringify(ACTIVE_BANK_KEY)) {
        return { Item: override };
      }
      if (kind === 'GetCommand' || kind === 'QueryCommand' || kind === 'BatchGetCommand') {
        return real.send(command as never);
      }
      return {};
    },
  };
  return {
    db: client as unknown as DynamoDBDocumentClient,
    setExisting(categories: typeof existing) { existing = categories; },
  };
}

function event(path: string, body: unknown, slug?: string): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    rawPath: path, body: JSON.stringify(body), isBase64Encoded: false,
    pathParameters: { setId: 'eval', ...(slug ? { slug } : {}) },
    requestContext: { authorizer: { jwt: { claims: { sub: 'generation-eval' } } } },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

async function main(): Promise<void> {
  const bucket = arg('bucket');
  const table = arg('table');
  if (!bucket || !table) throw new Error('--bucket and --table are required');
  const cases: Case[] = arg('cases') ? JSON.parse(readFileSync(arg('cases')!, 'utf8')) : DEFAULT_CASES;
  const boards = Number(arg('boards') ?? 5);
  const difficulty = arg('difficulty') ?? 'party';
  const version = arg('version');
  const override = version
    ? { ...ACTIVE_BANK_KEY, status: 'ready', format: INDEX_FORMAT, version, indexPrefix: `topic-index/${version}/` }
    : undefined;

  const usage = new Map<string, { input: number; output: number; calls: number }>();
  const runtime = new BedrockRuntimeClient({ region: 'us-east-1' });
  runtime.middlewareStack.add(next => async args => {
    const result = await next(args);
    const input = args.input as { modelId?: string };
    const output = result.output as { usage?: { inputTokens?: number; outputTokens?: number } };
    const entry = usage.get(input.modelId ?? '?') ?? { input: 0, output: 0, calls: 0 };
    entry.calls++;
    entry.input += output.usage?.inputTokens ?? 0;
    entry.output += output.usage?.outputTokens ?? 0;
    usage.set(input.modelId ?? '?', entry);
    return result;
  }, { step: 'initialize' });

  const { db, setExisting } = sandbox(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })), table, override);
  const typesafeKey = process.env.TYPESAFE_API_KEY;
  const model = new BedrockModelClient(runtime, 'us.amazon.nova-2-lite-v1:0', 'amazon.titan-embed-text-v2:0',
    typesafeKey ? new JevClient(async () => typesafeKey) : undefined);
  const judge = new BedrockModelClient(runtime, arg('judge') ?? 'us.anthropic.claude-sonnet-4-6', 'unused');
  const bank = new TopicBank(db, table, new S3IndexStore(new S3Client({ region: 'us-east-1' }), bucket), { auditModel: model });
  const wikipedia = new Wikipedia(fetch);
  const outcomes: unknown[] = [];
  const log = console.log;
  console.log = (...items: unknown[]) => {
    try {
      const parsed = JSON.parse(String(items[0]));
      if (parsed?.type) { outcomes.push(parsed); return; }
    } catch { /* not a structured log line */ }
    console.error(...items);
  };
  const handler = createGenerateHandler({
    db, setsTable: SETS_TABLE, bankTable: table, bank, model, wikipedia, grounded: true,
    mapper: new SeedMapper(bank, model, db, table, { wikipedia }),
    limits: { perUser: 1_000_000, global: 1_000_000 },
  });
  const warm = Date.now();
  const index = await bank.active();
  console.error(`index ${index.version} warm-up ${Date.now() - warm}ms`);

  async function review(categories: { name: string; questions: Clue[] }[]) {
    const numbered = categories.flatMap(category => category.questions.map(question => ({ category: category.name, ...question })));
    const text = numbered.map((item, i) => `${i + 1}. [${item.category}, $${item.value}] ${item.clue} → ${item.answer}`).join('\n');
    for (let attempt = 1; ; attempt++) {
      try {
        const reply = await judge.converse(JUDGE_SYSTEM, text, { maxTokens: 4000 });
        return { numbered, judged: extractJson(reply, '{') as Judged };
      } catch (error) {
        if (attempt >= 3) return { numbered, judged: { clues: [], enemies: [] } as Judged, judgeError: String(error) };
      }
    }
  }

  const results = [];
  for (const item of cases) {
    const slug = item.existing ? item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') : undefined;
    setExisting(item.existing ? [{ name: item.name, slug: slug!, questions: [100, 200, 300, 400, 500].map(value =>
      item.existing!.find(question => question.value === value) ?? { value, clue: '', answer: '' }) }] : []);
    const before = outcomes.length;
    const started = Date.now();
    const response = await handler(event(`/sets/eval/categories${slug ? `/${slug}/generate` : '/generate'}`,
      item.existing ? { difficulty } : { name: item.name, difficulty, ...(item.hint ? { hint: item.hint } : {}) }, slug)) as { statusCode: number; body: string };
    const ms = Date.now() - started;
    const body = JSON.parse(response.body);
    const row: Record<string, unknown> = {
      name: item.name, mode: item.existing ? 'fill' : 'named', status: response.statusCode, ms,
      interpretation: body.interpretation, outcome: outcomes.slice(before).find(o => (o as { type: string }).type === 'generation_outcome'),
    };
    if (response.statusCode === 200) {
      const questions = (body.category.questions as (Clue & { bankOrigin?: { generated?: unknown } })[])
        .filter(question => question.clue.trim());
      row.questions = questions.map(question => ({ value: question.value, clue: question.clue, answer: question.answer,
        origin: item.existing?.some(e => e.value === question.value) ? 'existing'
          : question.bankOrigin?.generated ? 'wikipedia' : 'bank' }));
      row.review = await review([{ name: item.name, questions }]);
    } else {
      row.message = body.message;
    }
    results.push(row);
    console.error(`${item.name}${item.existing ? ' (fill)' : ''}: ${response.statusCode} in ${ms}ms`);
  }

  const boardResults = [];
  setExisting([]);
  for (let i = 0; i < boards; i++) {
    const started = Date.now();
    const response = await handler(event('/sets/eval/generate-board', { difficulty })) as { statusCode: number; body: string };
    const ms = Date.now() - started;
    const body = JSON.parse(response.body);
    const row: Record<string, unknown> = { board: i + 1, status: response.statusCode, ms };
    if (response.statusCode === 200) {
      const categories = body.categories as { name: string; questions: Clue[] }[];
      row.categories = categories.map(category => ({ name: category.name,
        questions: category.questions.map(({ value, clue, answer }) => ({ value, clue, answer })) }));
      row.review = await review(categories);
    } else {
      row.message = body.message;
    }
    boardResults.push(row);
    console.error(`board ${i + 1}: ${response.statusCode} in ${ms}ms`);
  }
  console.log = log;

  const generated = (row: Record<string, unknown>) => {
    const review = row.review as { numbered: { value: number; category: string }[]; judged: Judged } | undefined;
    if (!review) return [];
    const existing = new Set(((row.questions as { value: number; origin: string }[] | undefined) ?? [])
      .filter(question => question.origin === 'existing').map(question => question.value));
    return review.judged.clues.filter(verdict => !existing.has(review.numbered[verdict.n - 1]?.value));
  };
  const all = [...results, ...boardResults];
  const verdicts = all.flatMap(generated);
  const latencies = results.map(row => row.ms as number).sort((a, b) => a - b);
  const price: Record<string, [number, number]> = {
    'us.amazon.nova-2-lite-v1:0': [0.33, 2.75], 'us.anthropic.claude-sonnet-4-6': [3, 15],
  };
  const cost = Object.fromEntries([...usage].map(([id, entry]) => [id, {
    ...entry, usd: price[id] ? +((entry.input * price[id][0] + entry.output * price[id][1]) / 1e6).toFixed(4) : null,
  }]));
  const summary = {
    version: index.version, difficulty, categories: results.length, boards: boardResults.length,
    failedRequests: all.filter(row => row.status !== 200).map(row => `${row.name ?? `board ${row.board}`}: ${row.status}`),
    unjudged: all.filter(row => (row.review as { judgeError?: string } | undefined)?.judgeError).map(row => row.name ?? `board ${row.board}`),
    generatedClues: verdicts.length,
    offTopic: verdicts.filter(verdict => !verdict.on_topic).length,
    incorrect: verdicts.filter(verdict => !verdict.correct).length,
    ambiguous: verdicts.filter(verdict => verdict.ambiguous).length,
    enemyPairs: all.reduce((sum, row) => sum + ((row.review as { judged: Judged } | undefined)?.judged.enemies.length ?? 0), 0),
    categoryP50ms: latencies[Math.floor(latencies.length * 0.5)],
    categoryP90ms: latencies[Math.floor(latencies.length * 0.9)],
    boardMaxMs: Math.max(...boardResults.map(row => row.ms as number)),
    cost,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (arg('out')) writeFileSync(arg('out')!, JSON.stringify({ summary, results, boards: boardResults }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
