import { assignSlots } from './assignment';
import { extractJson, ModelClient, ModelResponseError } from './bedrock';
import { questionFingerprint, questionRevision } from './records';
import { QuestionValue } from './selection';

const USER_AGENT = 'JeopardyPartyGame/1.0 (https://jeopardy.allmon.digital; question generation)';
const MAX_PAGES = 5;
const MAX_PASSAGE_CHARS = 2500;
const TARGET_PERCENT: Record<QuestionValue, number> = { 100: 85, 200: 65, 300: 45, 400: 28, 500: 12 };

export interface GeneratedQuestion {
  id: string;
  revision: string;
  clue: string;
  answer: string;
  value: QuestionValue;
  sourceTitle: string;
  sourceUrl: string;
}

interface Passage {
  title: string;
  url: string;
  text: string;
}

type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function normalized(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export async function fetchPassages(query: string, fetcher: Fetch, timeoutMs = 4000): Promise<Passage[]> {
  const call = async (params: Record<string, string>) => {
    const url = `https://en.wikipedia.org/w/api.php?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`;
    const response = await fetcher(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`Wikipedia request failed with ${response.status}`);
    return response.json() as Promise<{ query?: Record<string, unknown> }>;
  };
  const search = await call({ action: 'query', list: 'search', srsearch: query.slice(0, 200), srlimit: String(MAX_PAGES), srnamespace: '0' });
  const ids = ((search.query?.search ?? []) as { pageid?: unknown }[])
    .map(item => item.pageid).filter((id): id is number => typeof id === 'number');
  if (!ids.length) return [];
  const pages = await call({
    action: 'query', prop: 'extracts|info', inprop: 'url', exintro: '1', explaintext: '1', exlimit: String(ids.length),
    pageids: ids.join('|'),
  });
  return ((pages.query?.pages ?? []) as { title?: unknown; fullurl?: unknown; extract?: unknown }[])
    .filter(page => typeof page.title === 'string' && typeof page.fullurl === 'string' && typeof page.extract === 'string' &&
      page.extract.length > 200 && page.fullurl.startsWith('https://en.wikipedia.org/'))
    .map(page => ({ title: page.title as string, url: page.fullurl as string, text: (page.extract as string).slice(0, MAX_PASSAGE_CHARS) }));
}

const WRITE_SYSTEM = `You write trivia questions for a Jeopardy-style party game, using only facts stated in the given Wikipedia passages.
Reply with a JSON array of objects: {"clue": "...", "answer": "...", "page": <passage number>, "evidence": "<one sentence copied exactly from that passage that proves the answer>", "percentCorrect": <0-100 estimate of general adult players who would answer correctly>}

Rules:
- Each clue is a self-contained question that has exactly one correct answer, written for players who have not read the passage.
- The answer is short (a name, place, number, date or term), appears in the evidence sentence, and does not appear in the clue.
- Only use facts from the evidence sentence. Avoid facts likely to change (current office holders, records, ages, counts).
- Prefer answers that are specific named things a fan of the category would enjoy: people, places, titles, events, objects. Avoid technical jargon and textbook definitions; never write "This type of..." or "This term..." clues.
- Cover a range of difficulties close to the requested percentCorrect targets, and never repeat an answer.`;

const VERIFY_SYSTEM = `You fact-check trivia questions against evidence sentences.
For each item, reply true only if all hold:
- the evidence sentence clearly states the answer to the clue, and the clue has exactly one reasonable answer that it does not give away;
- the answer is the kind of thing the category name asks for (for "Songs" it must be a song, not an album; for "Capitals" a capital city) and is not just the category's own subject restated;
- the fact will not go stale: reject counts, totals, sales figures, records, rankings and anything "as of" a date;
- a fan of the category would find it a fair, interesting question rather than an obscure technicality;
- it is suitable for a family party game.
Reply with a JSON array of [index, true|false] pairs in input order.`;

interface Draft {
  clue: string;
  answer: string;
  passage: Passage;
  evidence: string;
  percentCorrect: number;
}

const STALE_CLUE = /\b(as of|currently|to date|so far|most recent|latest)\b/i;

function screenDrafts(
  reply: unknown, passages: readonly Passage[], forbiddenAnswers: ReadonlySet<string>, categoryName: string,
): Draft[] {
  const singular = (text: string) => text.split(' ').map(word => word.replace(/(?<=[^s])s$/, '')).join(' ');
  const categoryWords = new Set(normalized(categoryName).split(' ').map(singular));
  const restatesCategory = (key: string) => singular(key).split(' ').every(word => categoryWords.has(word));
  if (!Array.isArray(reply)) throw new ModelResponseError('Invalid generated questions');
  const answers = new Set(forbiddenAnswers);
  const drafts: Draft[] = [];
  for (const item of reply) {
    if (typeof item !== 'object' || item === null) continue;
    const { clue, answer, page, evidence, percentCorrect } = item as Record<string, unknown>;
    if (typeof clue !== 'string' || typeof answer !== 'string' || typeof evidence !== 'string' ||
        typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > passages.length ||
        typeof percentCorrect !== 'number' || percentCorrect < 0 || percentCorrect > 100) continue;
    const cleanClue = clue.replace(/\s+/g, ' ').trim();
    const cleanAnswer = answer.replace(/\s+/g, ' ').trim();
    const passage = passages[page - 1];
    const key = normalized(cleanAnswer);
    if (cleanClue.length < 20 || cleanClue.length > 250 || !key || cleanAnswer.length > 60 || answers.has(key) ||
        normalized(cleanClue).includes(key) || evidence.length < 20 || STALE_CLUE.test(cleanClue) ||
        restatesCategory(key) ||
        !normalized(passage.text).includes(normalized(evidence)) || !normalized(evidence).includes(key)) continue;
    answers.add(key);
    drafts.push({ clue: cleanClue, answer: cleanAnswer, passage, evidence, percentCorrect: Math.round(percentCorrect) });
  }
  return drafts;
}

/**
 * Writes grounded questions for the missing values. Every returned question quotes a passage
 * sentence that contains its answer and was approved by a separate verification call.
 */
export async function generateGroundedQuestions(
  model: ModelClient,
  fetcher: Fetch,
  category: { name: string; description: string },
  values: readonly QuestionValue[],
  forbiddenAnswers: readonly string[] = [],
): Promise<GeneratedQuestion[]> {
  if (!values.length) return [];
  const topic = category.description.replace(/^(questions|trivia|clues)\s+(about|on)\s+/i, '').replace(/\.$/, '');
  const passages = await fetchPassages(`${category.name} ${topic}`.slice(0, 200), fetcher);
  if (!passages.length) return [];
  const verified: Draft[] = [];
  const used = new Set(forbiddenAnswers.map(normalized));
  for (let attempt = 0; attempt < 2 && verified.length < values.length; attempt++) {
    const count = Math.min(10, 2 * (values.length - verified.length) + 1);
    const request = {
      category: category.name, meaning: category.description, count,
      percentCorrectTargets: values.map(value => TARGET_PERCENT[value]), avoidAnswers: [...used].slice(0, 40),
      passages: passages.map((passage, index) => ({ number: index + 1, title: passage.title, text: passage.text })),
    };
    let drafts: Draft[];
    let verdictReply: unknown;
    try {
      drafts = screenDrafts(extractJson(await model.converse(WRITE_SYSTEM,
        `INPUT:\n${JSON.stringify(request)}\n\nNow output exactly ${count} questions as a JSON array, each with a different answer, ` +
        'drawing on as many different passages as possible.', { maxTokens: 300 * count + 300 }), '['), passages, used, category.name);
      if (!drafts.length) continue;
      verdictReply = extractJson(await model.converse(VERIFY_SYSTEM,
        `CATEGORY: ${JSON.stringify(category.name)} (${category.description})\nITEMS:\n${JSON.stringify(drafts.map((draft, index) =>
          ({ index, clue: draft.clue, answer: draft.answer, evidence: draft.evidence })))}\n\nNow output only the JSON array of verdicts.`,
      { maxTokens: 12 * drafts.length + 100 }), '[');
    } catch (error) {
      if (error instanceof ModelResponseError) continue;
      throw error;
    }
    const approved = new Set<number>();
    if (Array.isArray(verdictReply)) {
      for (const row of verdictReply) {
        if (Array.isArray(row) && Number.isInteger(row[0]) && row[1] === true) approved.add(row[0] as number);
      }
    }
    drafts.forEach((draft, index) => {
      used.add(normalized(draft.answer));
      if (approved.has(index)) verified.push(draft);
    });
  }
  const assignment = assignSlots(values.length, verified.length + values.length, (slot, index) =>
    index >= verified.length ? 10_000 : Math.abs(verified[index].percentCorrect - TARGET_PERCENT[values[slot]]));
  if (!assignment) return [];
  return assignment.flatMap((index, slot) => {
    const draft = verified[index];
    if (!draft) return [];
    return [{
      id: questionFingerprint(draft.clue, draft.answer), revision: questionRevision(draft.clue, draft.answer, []),
      clue: draft.clue, answer: draft.answer, value: values[slot], sourceTitle: draft.passage.title, sourceUrl: draft.passage.url,
    }];
  });
}
