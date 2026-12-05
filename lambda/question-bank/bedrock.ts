import { BedrockRuntimeClient, ConverseCommand, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { categoryState, decideFit } from './decisions';
import { DecisionModel } from './jev';

export interface ModelClient {
  /** Returns the model's text reply. `system` is cached by Bedrock when `cacheSystem` is set. */
  converse(system: string, user: string, options: { maxTokens: number; cacheSystem?: boolean }): Promise<string>;
  embed(text: string): Promise<number[]>;
  /** Jev, for closed-set judgments (fit, fact checks, audits); the text model is the fallback when it fails. */
  readonly decisions?: DecisionModel;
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
    readonly decisions?: DecisionModel,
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
  /** One-sentence meaning shown to the player ("Katseye, the Los Angeles-based girl group"). */
  description: string;
  topics: string[];
  answerTypes: string[];
  scope?: 'subject' | 'entity' | 'format';
  entityTitle?: string;
  clueFormat?: 'standard' | 'quote-speaker' | 'definition-term' | 'title-creator' | 'description-name';
  answerType?: string;
  timeConstraint?: { from: number; to: number };
  modern?: boolean;
  include?: string[];
  exclude?: string[];
  searchQueries?: string[];
  formatHint?: string;
}

const CLUE_FORMAT_TEXT: Record<NonNullable<SeedProfile['clueFormat']>, string> = {
  standard: 'any clear trivia question',
  'quote-speaker': 'the clue quotes something and the answer is who said or wrote it',
  'definition-term': 'the clue gives a definition or usage and the answer is the term itself',
  'title-creator': 'the clue names a work and the answer is its creator',
  'description-name': 'the clue describes a specific thing and the answer is its name',
};

/** Category rules shared by every prompt that judges or writes questions for a category. */
export function categoryBrief(name: string, profile: SeedProfile): string {
  const lines = [
    `CATEGORY: ${JSON.stringify(name.slice(0, 120))}`,
    `MEANING: ${profile.description}`,
  ];
  if (profile.answerType) lines.push(`EVERY ANSWER MUST BE: ${profile.answerType}`);
  if (profile.clueFormat && profile.clueFormat !== 'standard') lines.push(`CLUE FORMAT: ${CLUE_FORMAT_TEXT[profile.clueFormat]}`);
  if (profile.formatHint) lines.push(`PLAYER'S FORMAT HINT: ${profile.formatHint}`);
  if (profile.timeConstraint) {
    const { from, to } = profile.timeConstraint;
    lines.push(`TIME RANGE: only events, releases or facts from ${from === to ? from : `${from}-${to}`}; the clue must say the year`);
  }
  if (profile.include?.length) lines.push(`BELONGS, FOR EXAMPLE: ${profile.include.join('; ')}`);
  if (profile.exclude?.length) lines.push(`DOES NOT BELONG: ${profile.exclude.join('; ')}`);
  return lines.join('\n');
}

const FIT_SYSTEM = `You are a strict editor checking whether trivia questions belong in a Jeopardy-style category chosen by a player.
Accept a question only if a typical player who picked this category would immediately agree it is about the category's MEANING, the answer is the required kind, and the question is fair.
Reject when any of these hold:
- the subject appears only in passing, or the link to the category is loose or indirect;
- it plays on a word in the category name with a different meaning (for "The Hunger Games", a beast that is "ravenous"; for "Katseye", facts about cats);
- it is about the category's own concept or vocabulary instead of a real example (for "Urban Dictionary Terms", questions about the word "slang" or about slang dictionaries);
- the answer is not the required kind, or the clue does not follow the required clue format;
- it ignores a qualifier in the category name or MEANING (for "Streaming Shows", a show that first aired on broadcast or cable TV; for "90s Movies", a 1980s film);
- a TIME RANGE is given and the question is about a different time;
- RECENT is given and the question breaks it;
- it is unanswerable without missing context, has more than one correct answer ("one of the..."), asks for two things, uses subjective wording ("associated with"), or the answer is wrong, doubtful or likely outdated.
Reply with a JSON array of [id, true|false] pairs, one per input question, in input order.`;

// Sent only for modern categories, so its examples cannot steer the fit check of other categories.
const RECENT_RULE = 'RECENT: players expect present-day examples of this subject. Reject answers that are dated or old-fashioned ' +
  'for it, unless the MEANING asks for its history. For slang, meme or trend categories, that includes ordinary dictionary ' +
  'words and older criminal, regional or British slang; only terms that became popular in the internet era fit.';

export async function checkFit(
  model: ModelClient,
  category: { name: string; description: string; profile?: SeedProfile },
  items: readonly { id: string; clue: string; answer: string }[],
): Promise<Set<string>> {
  if (!items.length) return new Set();
  if (model.decisions) {
    try {
      return await decideFit(model.decisions, categoryState(category.name, category.profile, category.description),
        category.profile?.modern === true, items);
    } catch (error) {
      console.warn('Jev fit check failed; using the text model', { error: error instanceof Error ? error.message : error });
    }
  }
  const keys = items.map((_, index) => `q${index}`);
  const payload = items.map((item, index) => ({ id: keys[index], q: item.clue.slice(0, 300), a: item.answer.slice(0, 80) }));
  const reply = extractJson(await model.converse(FIT_SYSTEM,
    `${categoryBrief(category.name, category.profile ?? { kind: 'topic', description: category.description, topics: [], answerTypes: [] })}` +
    (category.profile?.modern ? `\n${RECENT_RULE}` : '') +
    `\n\nQUESTIONS:\n` +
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
