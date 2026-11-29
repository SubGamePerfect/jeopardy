import { BedrockRuntimeClient, ConverseCommand, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { ANSWER_TYPES, TOPICS } from './taxonomy';

export interface ModelClient {
  /** Returns the model's text reply. `system` is cached by Bedrock when `cacheSystem` is set. */
  converse(system: string, user: string, options: { maxTokens: number; cacheSystem?: boolean }): Promise<string>;
  embed(text: string): Promise<number[]>;
}

export class ModelResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelResponseError';
  }
}

export class BedrockModelClient implements ModelClient {
  constructor(
    private readonly client: BedrockRuntimeClient,
    private readonly textModel: string,
    private readonly embeddingModel: string,
  ) {}

  async converse(system: string, user: string, options: { maxTokens: number; cacheSystem?: boolean }): Promise<string> {
    const response = await this.client.send(new ConverseCommand({
      modelId: this.textModel,
      system: [{ text: system }, ...(options.cacheSystem ? [{ cachePoint: { type: 'default' as const } }] : [])],
      messages: [{ role: 'user', content: [{ text: user }] }],
      inferenceConfig: { maxTokens: options.maxTokens, temperature: 0 },
    }));
    return (response.output?.message?.content ?? []).map(part => part.text ?? '').join('');
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.send(new InvokeModelCommand({
      modelId: this.embeddingModel, contentType: 'application/json', accept: 'application/json',
      body: JSON.stringify({ inputText: text.slice(0, 2000), dimensions: 256, normalize: true }),
    }));
    const body = JSON.parse(new TextDecoder().decode(response.body)) as { embedding?: unknown };
    if (!Array.isArray(body.embedding) || !body.embedding.every(value => typeof value === 'number')) {
      throw new ModelResponseError('Invalid embedding response');
    }
    return body.embedding;
  }
}

/** Extracts the outermost JSON value of the given kind from a model reply (tolerates code fences). */
export function extractJson(text: string, open: '[' | '{'): unknown {
  const close = open === '[' ? ']' : '}';
  const start = text.indexOf(open);
  const end = text.lastIndexOf(close);
  if (start < 0 || end < start) throw new ModelResponseError('Model reply has no JSON');
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new ModelResponseError('Model reply has malformed JSON');
  }
}

export interface SeedProfile {
  kind: 'topic' | 'wordplay';
  description: string;
  topics: string[];
  answerTypes: string[];
}

const TOPIC_IDS = new Set(TOPICS.map(topic => topic.id));
const ANSWER_TYPE_IDS = new Set<string>(ANSWER_TYPES);

const SEED_SYSTEM = `You interpret category names typed by players of a Jeopardy-style trivia game.
Given a category name (and sometimes example clues already in it), reply with one JSON object:
{"kind": "topic" | "wordplay", "description": "<one sentence describing which trivia questions belong>", "topics": [topic ids], "answerTypes": [answer types]}

kind: "wordplay" when the category depends on the form of the answers rather than their subject (rhymes, letters, puns, "before & after", anagrams, quotation-mark gimmicks); otherwise "topic".
description: a plain sentence such as "Questions about planets, stars, astronauts and space exploration." Interpret the name the way a typical player would; for ambiguous names pick the most common meaning, using the example clues when given.
topics: 1 to 4 ids copied exactly from TOPICS, most relevant first; [] if none fit.
answerTypes: 0 to 3 values from ANSWER_TYPES if the category implies what the answers are (e.g. "Capital Cities" -> place.capital-city); otherwise [].

ANSWER_TYPES: ${ANSWER_TYPES.join(', ')}

TOPICS:
${TOPICS.map(topic => `${topic.id}: ${topic.label}${topic.aliases?.length ? ` (${topic.aliases.join(', ')})` : ''}`).join('\n')}`;

export async function interpretSeed(
  model: ModelClient,
  name: string,
  examples: readonly { clue: string; answer: string }[] = [],
): Promise<SeedProfile> {
  const input = { name: name.slice(0, 80), examples: examples.slice(0, 4).map(example => ({
    clue: example.clue.slice(0, 200), answer: example.answer.slice(0, 60),
  })) };
  const reply = extractJson(await model.converse(SEED_SYSTEM,
    `CATEGORY:\n${JSON.stringify(input)}\n\nNow output the JSON object.`, { maxTokens: 300, cacheSystem: true }), '{');
  const value = reply as Record<string, unknown>;
  if (typeof value !== 'object' || value === null || typeof value.description !== 'string' || !value.description.trim()) {
    throw new ModelResponseError('Invalid seed interpretation');
  }
  const ids = (list: unknown, allowed: Set<string>, limit: number) => Array.isArray(list)
    ? [...new Set(list.filter((item): item is string => typeof item === 'string' && allowed.has(item)))].slice(0, limit)
    : [];
  return {
    kind: value.kind === 'wordplay' ? 'wordplay' : 'topic',
    description: value.description.trim().slice(0, 300),
    topics: ids(value.topics, TOPIC_IDS, 4),
    answerTypes: ids(value.answerTypes, ANSWER_TYPE_IDS, 3),
  };
}

const FIT_SYSTEM = `You check whether trivia questions belong in a Jeopardy-style category chosen by a player.
For each input question decide: would a typical player who picked this category agree the question clearly belongs in it? Questions that only mention the subject in passing do not belong. Also reject questions that are unanswerable without missing context, have a wrong or doubtful answer, or are likely outdated.
Reply with a JSON array of [id, true|false] pairs, one per input question, in input order.`;

export async function checkFit(
  model: ModelClient,
  category: { name: string; description: string },
  items: readonly { id: string; clue: string; answer: string }[],
): Promise<Set<string>> {
  if (!items.length) return new Set();
  const keys = items.map((_, index) => `q${index}`);
  const payload = items.map((item, index) => ({ id: keys[index], q: item.clue.slice(0, 300), a: item.answer.slice(0, 80) }));
  const reply = extractJson(await model.converse(FIT_SYSTEM,
    `CATEGORY: ${JSON.stringify(category.name.slice(0, 80))}\nMEANING: ${category.description}\n\nQUESTIONS:\n` +
    `${JSON.stringify(payload)}\n\nNow output the verdicts.`, { maxTokens: 12 * items.length + 100 }), '[');
  if (!Array.isArray(reply)) throw new ModelResponseError('Invalid fit verdicts');
  const verdicts = new Map<string, boolean>();
  for (const row of reply) {
    if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'boolean' && !verdicts.has(row[0])) {
      verdicts.set(row[0], row[1]);
    }
  }
  // Strict coverage: a question without an explicit verdict is rejected.
  if (keys.filter(key => verdicts.has(key)).length < Math.ceil(keys.length / 2)) {
    throw new ModelResponseError('Fit verdicts cover too few questions');
  }
  return new Set(items.filter((_, index) => verdicts.get(keys[index]) === true).map(item => item.id));
}
