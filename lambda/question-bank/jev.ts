import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

/** TypeSafe's Jev, a System One model: it answers typed questions about `state`; it never writes text. */
export const JEV_MODEL = 'jev-1.14.0';
const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

export type JevCriteria = Record<string, string>;
export type JevInstructions = string | Record<string, unknown>;
export type JevQuestion =
  | { type: 'noul'; instructions: JevInstructions; criteria?: { true: string; false: string } }
  | { type: 'choice'; instructions: JevInstructions; criteria: JevCriteria };

export type JevAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number> };

export interface DecisionModel {
  readonly model: string;
  /** Answers every question against the same state; throws on any API failure, never returns a guess. */
  ask(state: unknown, questions: Record<string, JevQuestion>, label: string, timeoutMs?: number): Promise<Record<string, JevAnswer>>;
}

export class JevError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JevError';
  }
}

/** Reads a Noul probability, failing loudly when the answer is missing so code never mistakes it for "no". */
export function noul(answers: Record<string, JevAnswer>, id: string): number {
  const answer = answers[id];
  if (answer?.type !== 'noul' || !(answer.noul >= 0 && answer.noul <= 1)) throw new JevError(`No Noul answer for ${id}`);
  return answer.noul;
}

export class JevClient implements DecisionModel {
  readonly model = JEV_MODEL;

  constructor(
    private readonly apiKey: () => Promise<string>,
    private readonly options: { fetcher?: typeof fetch; timeoutMs?: number; attempts?: number } = {},
  ) {}

  async ask(
    state: unknown, questions: Record<string, JevQuestion>, label: string, timeoutMs?: number,
  ): Promise<Record<string, JevAnswer>> {
    const started = Date.now();
    const key = await this.apiKey();
    const fetcher = this.options.fetcher ?? fetch;
    const attempts = this.options.attempts ?? 2;
    const body = JSON.stringify({ model: JEV_MODEL, state, questions });
    let response: Response | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      response = await fetcher(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs ?? this.options.timeoutMs ?? 5000),
      });
      if (response.status !== 429 && response.status < 500) break;
      if (attempt + 1 < attempts) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await new Promise(resolve => setTimeout(resolve, retryAfter > 0 ? Math.min(retryAfter, 2) * 1000 : 250));
      }
    }
    const parsed = await response!.json().catch(() => undefined) as {
      answers?: Record<string, JevAnswer>; usage?: { input_tokens?: number }; model?: string; detail?: unknown;
    } | undefined;
    if (!response!.ok) {
      throw new JevError(`Jev returned ${response!.status}: ${JSON.stringify(parsed?.detail ?? '').slice(0, 200)}`);
    }
    if (!parsed?.answers || typeof parsed.answers !== 'object') throw new JevError('Jev returned no answers');
    console.log(JSON.stringify({
      type: 'jev_call', label, model: parsed.model, questions: Object.keys(questions).length,
      inputTokens: parsed.usage?.input_tokens, latencyMs: Date.now() - started,
    }));
    return parsed.answers;
  }
}

let shared: JevClient | undefined;

/**
 * The Jev client configured for this Lambda, or undefined when no TypeSafe key parameter is set.
 * The key is read from SSM once per container and never logged.
 */
export function jevFromEnvironment(): JevClient | undefined {
  const parameter = process.env.TYPESAFE_API_KEY_PARAMETER;
  if (!parameter) return undefined;
  if (shared) return shared;
  let key: Promise<string> | undefined;
  const load = () => {
    key ??= new SSMClient({}).send(new GetParameterCommand({ Name: parameter, WithDecryption: true }))
      .then(result => {
        const value = result.Parameter?.Value?.trim();
        if (!value) throw new JevError('TypeSafe API key parameter is empty');
        return value;
      })
      .catch(error => {
        key = undefined;
        throw error;
      });
    return key;
  };
  shared = new JevClient(load);
  return shared;
}
