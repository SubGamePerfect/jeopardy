import { createHash, randomBytes } from 'crypto';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { answerKey } from './answers';
import { AnswerModel, JudgeQuestion } from './answer-judge';

const MAX_KEY_LENGTH = 200;
const UNAMBIGUOUS_KEY_LENGTH = 12;

function boundedKey(key: string): string {
  return key.length <= MAX_KEY_LENGTH ? key : `sha256:${createHash('sha256').update(key).digest('hex')}`;
}

/** Short single-word answers ("Jordan", "Mercury") can mean different things in different clues. */
export function isUnambiguousAnswer(answer: string): boolean {
  const core = answer.replace(/\([^)]*\)/gu, ' ').trim();
  const words = core.split(/\s+/u).filter(word => answerKey(word));
  return words.length >= 2 || answerKey(core).length >= UNAMBIGUOUS_KEY_LENGTH;
}

export function answerMatchKeys(question: JudgeQuestion, submitted: string) {
  const given = answerKey(submitted);
  const expected = answerKey(question.answer);
  if (!given || !expected) return undefined;
  const clueHash = createHash('sha256').update(`${question.clue}\u0000${question.answer}`).digest('hex');
  return {
    clue: { PK: `ANSWERMATCH#CLUE#${clueHash}`, SK: boundedKey(given) },
    global: { PK: `ANSWERMATCH#${boundedKey(expected)}`, SK: boundedKey(given) },
  };
}

/**
 * Wraps an AnswerModel with a verdict cache in the question bank table.
 * Acceptances for unambiguous answers are shared by every clue with the same answer; everything else is per clue.
 * User-written clues may read shared acceptances but never write them: their author controls both the clue and
 * the expected answer, so a coaxed acceptance would otherwise leak into every other game.
 * Cache failures never block judging, and model errors/uncertain replies are never cached.
 */
export function cachingAnswerModel(
  ddb: DynamoDBDocumentClient, table: string, model: AnswerModel, modelId: string, clock: () => number = Date.now,
): AnswerModel {
  return async (question, submitted) => {
    const keys = answerMatchKeys(question, submitted);
    if (!keys) return model(question, submitted);
    const shareable = isUnambiguousAnswer(question.answer);

    try {
      const [clueHit, globalHit] = await Promise.all([
        ddb.send(new GetCommand({ TableName: table, Key: keys.clue })),
        shareable ? ddb.send(new GetCommand({ TableName: table, Key: keys.global })) : Promise.resolve(undefined),
      ]);
      const hit = clueHit.Item ?? (globalHit?.Item?.verdict === true ? globalHit.Item : undefined);
      if (hit && typeof hit.verdict === 'boolean') {
        await ddb.send(new UpdateCommand({
          TableName: table, Key: { PK: hit.PK, SK: hit.SK },
          UpdateExpression: 'ADD hits :one', ExpressionAttributeValues: { ':one': 1 },
        })).catch(() => undefined);
        return hit.verdict;
      }
    } catch (error) {
      console.warn('Answer cache read failed', { error: error instanceof Error ? error.name : 'unknown' });
    }

    const started = clock();
    const verdict = await model(question, submitted);
    if (verdict === undefined) return verdict;
    const finished = clock();
    const judgedAt = new Date(finished).toISOString();
    const scope = verdict && shareable && !question.userWritten ? 'global' : 'clue';
    const writes = [
      ddb.send(new PutCommand({ TableName: table, Item: {
        ...(scope === 'global' ? keys.global : keys.clue),
        verdict, modelId, judgedAt, hits: 0, expected: question.answer, submitted,
      } })),
      ddb.send(new PutCommand({ TableName: table, Item: {
        PK: `ANSWERJUDGE#${judgedAt.slice(0, 10)}`, SK: `${judgedAt}#${randomBytes(4).toString('hex')}`,
        clue: question.clue, expected: question.answer, aliases: question.aliases.slice(0, 10), submitted,
        verdict, scope, modelId, latencyMs: Math.max(0, finished - started),
      } })),
    ];
    const results = await Promise.allSettled(writes);
    if (results.some(result => result.status === 'rejected')) console.warn('Answer cache write failed');
    return verdict;
  };
}
