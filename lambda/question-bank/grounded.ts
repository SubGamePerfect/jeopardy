import { screenQuestion } from './answer-screen';
import { assignSlots } from './assignment';
import { categoryBrief, extractJson, ModelClient, ModelResponseError, SeedProfile } from './bedrock';
import { withinTimeRange } from './contract';
import { questionFingerprint, questionRevision } from './records';
import { Difficulty, QuestionValue } from './selection';
import { ArticleSection, Wikipedia } from './wikipedia';

const MAX_PAGES = 4;
const MAX_PASSAGES = 14;
const MAX_PASSAGE_CHARS = 1500;
const MAX_TOTAL_CHARS = 16_000;

/** Share of players expected to answer each value correctly. Party is gentler for casual groups. */
export const TARGET_PERCENT: Record<Difficulty, Record<QuestionValue, number>> = {
  classic: { 100: 85, 200: 65, 300: 45, 400: 28, 500: 12 },
  party: { 100: 90, 200: 78, 300: 65, 400: 52, 500: 40 },
};

export interface GeneratedQuestion {
  id: string;
  revision: string;
  clue: string;
  answer: string;
  value: QuestionValue;
  sourceTitle: string;
  sourceUrl: string;
}

export interface GroundedResult {
  selected: GeneratedQuestion[];
  /** Verified questions that were not needed, valued by their own difficulty; used to repair audit flags. */
  reserves: GeneratedQuestion[];
}

interface Passage {
  title: string;
  url: string;
  heading: string;
  text: string;
}

function normalized(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function chunks(section: ArticleSection): Passage[] {
  const out: Passage[] = [];
  let current = '';
  for (const paragraph of section.text.split('\n')) {
    if (current && current.length + paragraph.length + 1 > MAX_PASSAGE_CHARS) {
      out.push({ title: section.page, url: section.url, heading: section.heading, text: current });
      current = '';
    }
    current = current ? `${current}\n${paragraph}` : paragraph.slice(0, MAX_PASSAGE_CHARS);
  }
  if (current.length >= 80) out.push({ title: section.page, url: section.url, heading: section.heading, text: current });
  return out;
}

/**
 * Collects passages from deep inside the category's articles, not only their introductions, so
 * five questions can cover different facets (members, works, history) of the same subject.
 */
export async function gatherPassages(
  wikipedia: Wikipedia, name: string, profile: SeedProfile, random: () => number = Math.random,
): Promise<Passage[]> {
  const titles: string[] = [];
  const addTitle = (title: string) => {
    if (titles.length < MAX_PAGES && !titles.includes(title)) titles.push(title);
  };
  if (profile.entityTitle) addTitle(profile.entityTitle);
  const queries = profile.searchQueries?.length ? profile.searchQueries : [`${name} ${profile.description}`.slice(0, 200)];
  const searches = await Promise.all(queries.map(query => wikipedia.search(query, 2).catch(() => [])));
  // Take each query's best page first so every query contributes before any contributes twice.
  for (let rank = 0; rank < 2; rank++) {
    for (const results of searches) if (results[rank]) addTitle(results[rank].title);
  }
  if (!titles.length) return [];
  const pages = await Promise.all(titles.map(title => wikipedia.sections(title).catch(() => [] as ArticleSection[])));
  const queues = pages.map(sections => {
    const all = sections.flatMap(chunks);
    if (all.length < 2) return all;
    // Keep the introduction first, then start the rest at a random point for variety between runs.
    const rest = all.slice(1);
    const start = Math.floor(random() * rest.length);
    return [all[0], ...rest.slice(start), ...rest.slice(0, start)];
  }).filter(queue => queue.length);
  const passages: Passage[] = [];
  let total = 0;
  for (let round = 0; passages.length < MAX_PASSAGES && queues.some(queue => queue.length > round); round++) {
    for (const queue of queues) {
      const passage = queue[round];
      if (!passage || passages.length >= MAX_PASSAGES || total + passage.text.length > MAX_TOTAL_CHARS) continue;
      passages.push(passage);
      total += passage.text.length;
    }
  }
  return passages;
}

const QUESTION_RULES = `- Exactly one correct answer: never "one of", "name one", "which two", "any of"; the answer is a single short name, title, place, number, date or term (not a sentence, list or two-part answer).
- Make the answer type explicit in the clue ("This K-pop group...", "This 2024 song...", "This slang term meaning...").
- The clue alone must single out the answer for a fan of the category: include a distinctive detail (a hit song, role, nickname, date or record). Never write vague clues that fit many people or works ("a singer who was among the top charts").
- No subjective wording ("associated with", "best", "famous for") and no facts that will go stale (current, latest, records, totals, ages, "as of").
- Write for players who have not read the passage; never refer to "the passage", "the article" or "this text".`;

const WRITE_SYSTEM = `You write trivia questions for a Jeopardy-style party game played mostly by teens and young adults, using only facts stated in the given Wikipedia passages.
Reply with a JSON array of objects: {"clue": "...", "answer": "...", "passage": <passage number>, "evidence": "<one sentence copied exactly from that passage that proves the answer>", "percentCorrect": <0-100 estimate of typical players who would answer correctly>}

Rules:
- Every question must match the CATEGORY brief: about its MEANING, with the required answer kind and clue format. Never write about other meanings of words in the category name or about the category's own vocabulary.
${QUESTION_RULES}
- The answer appears in the evidence sentence and does not appear in the clue.
- Cover different facets: use different passages and different people or works for each question, and never repeat an answer.
- Spread difficulty to match the requested percentCorrect targets. Easy questions use the most famous facts.
- Prefer famous people, works and events. Skip names that only appear in passing in a list.`;

const VERIFY_SYSTEM = `You are a strict editor fact-checking trivia questions for a party game against evidence sentences.
Reply true only if all hold:
- the evidence sentence clearly states the answer to the clue, and the clue does not give the answer away;
- the question fits the CATEGORY brief: about its MEANING (not a pun or another meaning of a word in the name, not the category's own vocabulary), with the required answer kind and clue format;
${QUESTION_RULES}
- a typical player who chose this category would find it fair and interesting, and it is suitable for a family party.
Reply with a JSON array of [index, true|false] pairs in input order.`;

interface Draft {
  clue: string;
  answer: string;
  passage: Passage;
  evidence: string;
  percentCorrect: number;
}

const STALE_CLUE = /\b(as of|currently|to date|so far|most recent|latest|the passage|the article|this text)\b/i;

function screenDrafts(
  reply: unknown, passages: readonly Passage[], forbiddenAnswers: ReadonlySet<string>, name: string, profile: SeedProfile,
): Draft[] {
  const singular = (text: string) => text.split(' ').map(word => word.replace(/(?<=[^s])s$/, '')).join(' ');
  const categoryWords = new Set(normalized(name).split(' ').map(singular));
  const restatesCategory = (key: string) => singular(key).split(' ').every(word => categoryWords.has(word));
  if (!Array.isArray(reply)) throw new ModelResponseError('Invalid generated questions');
  const answers = new Set(forbiddenAnswers);
  const drafts: Draft[] = [];
  for (const item of reply) {
    if (typeof item !== 'object' || item === null) continue;
    const { clue, answer, evidence, percentCorrect } = item as Record<string, unknown>;
    const number = (item as Record<string, unknown>).passage ?? (item as Record<string, unknown>).page;
    if (typeof clue !== 'string' || typeof answer !== 'string' || typeof evidence !== 'string' ||
        typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > passages.length ||
        typeof percentCorrect !== 'number' || percentCorrect < 0 || percentCorrect > 100) continue;
    const cleanClue = clue.replace(/\s+/g, ' ').trim();
    const cleanAnswer = answer.replace(/\s+/g, ' ').trim();
    const passage = passages[number - 1];
    const key = normalized(cleanAnswer);
    if (cleanClue.length < 20 || cleanClue.length > 250 || !key || cleanAnswer.length > 60 || answers.has(key) ||
        normalized(cleanClue).includes(key) || evidence.length < 20 || STALE_CLUE.test(cleanClue) ||
        restatesCategory(key) || screenQuestion({ clue: cleanClue, answer: cleanAnswer }) ||
        !withinTimeRange({ clue: cleanClue, answer: cleanAnswer }, profile.timeConstraint) ||
        !normalized(passage.text).includes(normalized(evidence)) || !normalized(evidence).includes(key)) continue;
    answers.add(key);
    drafts.push({ clue: cleanClue, answer: cleanAnswer, passage, evidence, percentCorrect: Math.round(percentCorrect) });
  }
  return drafts;
}

/** Maps 30-day pageviews of the answer's article to a rough percent-correct: famous things are easier. */
export function pageviewPercent(views: number): number {
  return Math.min(95, Math.max(5, 15 * Math.log10(views + 1) - 10));
}

async function blendPageviews(wikipedia: Wikipedia, drafts: Draft[]): Promise<void> {
  let views: Map<string, number>;
  try {
    views = await wikipedia.views(drafts.map(draft => draft.answer));
  } catch {
    return;
  }
  for (const draft of drafts) {
    const count = views.get(draft.answer);
    if (count !== undefined) draft.percentCorrect = Math.round(0.6 * draft.percentCorrect + 0.4 * pageviewPercent(count));
  }
}

function toQuestion(draft: Draft, value: QuestionValue): GeneratedQuestion {
  return {
    id: questionFingerprint(draft.clue, draft.answer), revision: questionRevision(draft.clue, draft.answer, []),
    clue: draft.clue, answer: draft.answer, value, sourceTitle: draft.passage.title, sourceUrl: draft.passage.url,
  };
}

/**
 * Writes grounded questions for the requested values. Every returned question quotes a passage
 * sentence that contains its answer and was approved by a separate verification call.
 */
export async function generateGroundedQuestions(
  model: ModelClient,
  wikipedia: Wikipedia,
  category: { name: string; profile: SeedProfile },
  values: readonly QuestionValue[],
  options: { forbiddenAnswers?: readonly string[]; difficulty?: Difficulty; random?: () => number } = {},
): Promise<GroundedResult> {
  if (!values.length) return { selected: [], reserves: [] };
  const { name, profile } = category;
  const targets = TARGET_PERCENT[options.difficulty ?? 'party'];
  const passages = await gatherPassages(wikipedia, name, profile, options.random);
  if (!passages.length) return { selected: [], reserves: [] };
  const brief = categoryBrief(name, profile);
  const verified: Draft[] = [];
  const used = new Set((options.forbiddenAnswers ?? []).map(normalized));
  // Ask for extras so the board audit has reserves to swap in.
  const wanted = values.length + 2;
  for (let attempt = 0; attempt < 2 && verified.length < wanted; attempt++) {
    const count = Math.min(12, 2 * (wanted - verified.length) + 1);
    const request = {
      count, percentCorrectTargets: values.map(value => targets[value]), avoidAnswers: [...used].slice(0, 40),
      passages: passages.map((passage, index) =>
        ({ number: index + 1, title: passage.title, section: passage.heading, text: passage.text })),
    };
    let drafts: Draft[];
    let verdictReply: unknown;
    try {
      drafts = screenDrafts(extractJson(await model.converse(WRITE_SYSTEM,
        `${brief}\n\nINPUT:\n${JSON.stringify(request)}\n\nNow output exactly ${count} questions as a JSON array, each with a different answer, ` +
        'drawing on as many different passages as possible.', { maxTokens: 300 * count + 300 }), '['), passages, used, name, profile);
      if (!drafts.length) continue;
      verdictReply = extractJson(await model.converse(VERIFY_SYSTEM,
        `${brief}\n\nITEMS:\n${JSON.stringify(drafts.map((draft, index) =>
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
  if (!verified.length) return { selected: [], reserves: [] };
  await blendPageviews(wikipedia, verified);
  const assignment = assignSlots(values.length, verified.length + values.length, (slot, index) =>
    index >= verified.length ? 10_000 : Math.abs(verified[index].percentCorrect - targets[values[slot]]));
  if (!assignment) return { selected: [], reserves: [] };
  const assigned = new Set<number>();
  const selected = assignment.flatMap((index, slot) => {
    const draft = verified[index];
    if (!draft) return [];
    assigned.add(index);
    return [toQuestion(draft, values[slot])];
  });
  const nearestValue = (percent: number) => values.reduce((best, value) =>
    Math.abs(targets[value] - percent) < Math.abs(targets[best] - percent) ? value : best, values[0]);
  const reserves = verified.flatMap((draft, index) => assigned.has(index) ? [] : [toQuestion(draft, nearestValue(draft.percentCorrect))]);
  return { selected, reserves };
}
