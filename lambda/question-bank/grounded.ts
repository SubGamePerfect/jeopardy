import { screenQuestion } from './answer-screen';
import { assignSlots } from './assignment';
import { categoryBrief, extractJson, ModelClient, ModelResponseError, SeedProfile } from './bedrock';
import { withinTimeRange } from './contract';
import { categoryState, decideVerified } from './decisions';
import { questionFingerprint, questionRevision } from './records';
import { Difficulty, QuestionValue } from './selection';
import { ArticleSection, Wikipedia } from './wikipedia';

const MAX_PAGES = 7;
const MAX_PASSAGES = 16;
const MAX_PASSAGE_CHARS = 1500;
const MAX_TOTAL_CHARS = 20_000;
const MAX_EXAMPLES = 4;
// Lists are mostly tables, which the plain-text extract drops; one is enough for an overview.
const MAX_LIST_PAGES = 1;
const LIST_PAGE = /^(lists?|index|outline) of /i;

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
  /** Why nothing was written, for the generation log. */
  empty?: 'no-passages' | 'no-drafts' | 'none-approved';
  /** The passages read, so a follow-up round for the same category can skip Wikipedia. */
  passages?: readonly Passage[];
}

export interface Passage {
  title: string;
  url: string;
  heading: string;
  text: string;
}

function normalized(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** "The Descendants" and "Descendants (2015 film)" both reduce to "descendants". */
function baseTitle(title: string): string {
  return normalized(title.replace(/\s*\([^)]*\)\s*$/, '')).replace(/^(the|a|an) /, '');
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
const STOP_WORDS = new Set(['about', 'from', 'that', 'this', 'with', 'were', 'their', 'have', 'been', 'such', 'into', 'than',
  'they', 'them', 'other', 'also', 'questions', 'specific', 'famous', 'popular', 'known', 'including']);
const stem = (word: string) => word.slice(0, 5);

function categoryTerms(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(word => !STOP_WORDS.has(word)).map(stem));
}

function termHits(text: string, terms: ReadonlySet<string>): number {
  const found = new Set((text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).map(stem));
  let hits = 0;
  for (const term of terms) if (found.has(term)) hits++;
  return hits;
}

export async function gatherPassages(
  wikipedia: Wikipedia, name: string, profile: SeedProfile, random: () => number = Math.random,
): Promise<Passage[]> {
  const titles: string[] = [];
  const excluded = new Set((profile.exclude ?? []).map(normalized));
  const addTitle = (title: string) => {
    // One page per name: "High School Musical" adds little after its franchise page, and "The Descendants" (2011)
    // after "Descendants (2015 film)" is a different film entirely.
    if (titles.length >= MAX_PAGES || titles.some(item => baseTitle(item) === baseTitle(title)) || excluded.has(normalized(title)) ||
        /\(disambiguation\)$/i.test(title)) return;
    if (LIST_PAGE.test(title) && titles.filter(item => LIST_PAGE.test(item)).length >= MAX_LIST_PAGES) return;
    titles.push(title);
  };
  if (profile.entityTitle) addTitle(profile.entityTitle);
  const queries = profile.searchQueries?.length ? profile.searchQueries : [`${name} ${profile.description}`.slice(0, 200)];
  // Broad subjects ("K Pop") and brands ("Disney Channel") need articles about famous examples (BTS, Hannah
  // Montana), not only the overview page, so five clues can each come from a different subject. Searching the
  // example with the category name finds the right "Descendants" among films of that name.
  const examples = profile.scope === 'format' ? [] : (profile.include ?? []).slice(0, MAX_EXAMPLES);
  const [searches, exampleHits] = await Promise.all([
    Promise.all(queries.map(query => wikipedia.search(query, 2).catch(() => []))),
    Promise.all(examples.map(example =>
      wikipedia.search(`${example.replace(/\s*\([^)]*\)\s*$/, '')} ${name}`, 3).catch(() => []))),
  ]);
  const exampleTitles = exampleHits.flatMap((results, index) => {
    const match = results.find(result => baseTitle(result.title) === baseTitle(examples[index]));
    return match ? [match.title] : [];
  });
  // The best overview page, then the famous examples (overview pages yield definitional answers such as
  // "streaming television"), then each other query's best page before any query contributes twice.
  if (searches[0]?.[0]) addTitle(searches[0][0].title);
  for (const title of exampleTitles) addTitle(title);
  for (const results of searches) if (results[0]) addTitle(results[0].title);
  for (const results of searches) if (results[1]) addTitle(results[1].title);
  if (!titles.length) return [];
  const pages = await Promise.all(titles.map(title => wikipedia.sections(title).catch(() => [] as ArticleSection[])));
  const terms = categoryTerms([name, profile.description, ...(profile.include ?? [])].join(' '));
  const queues = pages.map(sections => {
    const all = sections.flatMap(chunks);
    if (all.length < 2) return all;
    // Keep the introduction first, then the sections that share the most words with the category (so "TikTok
    // Trends" reads the music and food sections before the ones about bans), with jitter for variety between runs.
    const scored = all.slice(1).map(passage => ({ passage, score: termHits(`${passage.heading} ${passage.text}`, terms) + 1.5 * random() }));
    return [all[0], ...scored.sort((a, b) => b.score - a.score).map(item => item.passage)];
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
- Name the answer's real type: an actor or actress who plays a role is "This actress...", never "This character..."; a character is "This character...".
- The clue alone must single out the answer for a fan of the category: include a distinctive detail (a hit song, role, nickname, date or record). Never write vague clues that fit many people or works ("a singer who was among the top charts").
- No subjective wording ("associated with", "best", "famous for") and no facts that will go stale (current, latest, records, totals, ages, "as of").
- Write for players who have not read the passage; never refer to "the passage", "the article" or "this text".`;

const KIND_RULE = '- When the category pairs a name with a kind of thing ("Disney Villains", "NBA Trades"), every answer is one of those things; facts about the named brand itself (its features, owners, launches or policies) do not fit.';

const WRITE_SYSTEM = `You write trivia questions for a Jeopardy-style party game played mostly by teens and young adults, using only facts stated in the given Wikipedia passages.
Reply with a JSON array of objects: {"clue": "...", "answer": "...", "passage": <passage number>, "evidence": "<one sentence copied exactly from that passage that proves the answer>", "percentCorrect": <0-100 estimate of typical players who would answer correctly>}

Rules:
- Every question must match the CATEGORY brief: about its MEANING, with the required answer kind and clue format. Never write about other meanings of words in the category name or about the category's own vocabulary.
${KIND_RULE}
${QUESTION_RULES}
- The answer appears in the evidence sentence and does not appear in the clue.
- Every detail in the clue comes from the passages. The CATEGORY brief says what to ask about; do not copy its wording (networks, platforms, descriptions) into clues.
- Cover different facets: use different passages and different people or works for each question, and never repeat an answer.
- When the passages cover only a few subjects, vary the kind of answer instead of naming the same subject again: ask for a member, song, album, character, place, company, year or term from the passage.
- Spread difficulty to match the requested percentCorrect targets. Easy questions use the most famous facts.
- Prefer famous people, works and events. Skip names that only appear in passing in a list, and never build a clue from list membership ("is listed among", "one of the popular platforms").
- Keep every qualifier from the evidence ("highest-grossing American animated film" must not become "highest-grossing animated film"), copy relationships exactly (sister, not brother), and never mix facts about different subjects into one clue.`;

const VERIFY_SYSTEM = `You are a strict editor fact-checking trivia questions for a party game against Wikipedia passages.
Reply true only if all hold:
- the passage clearly states the answer to the clue, and the clue does not give the answer away;
- every detail in the clue (names, relationships, gender, numbers, dates, rankings and qualifiers such as "American", "non-English", "solo", "female", "first") is stated in the passage exactly; a detail that is added, changed or missing a qualifier makes the item false;
- the question fits the CATEGORY brief: about its MEANING (not a pun or another meaning of a word in the name, not the category's own vocabulary), with the required answer kind and clue format;
${KIND_RULE}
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
// Clues built from a list ("is listed among popular platforms") fit every item on that list.
const LIST_CLUE = /\b(?:is|was|are|were) (?:listed|mentioned|included|named|cited|noted) (?:among|as one of|in a list|alongside)\b|\bamong (?:the )?(?:popular|many|several|other|various)\b/i;

/** Answers and clues already on the board, which a new clue must neither name nor be named by. */
interface BoardContext {
  answers: readonly string[];
  clues: readonly string[];
}

function screenDrafts(
  reply: unknown, passages: readonly Passage[], forbiddenAnswers: ReadonlySet<string>, name: string, profile: SeedProfile,
  board: BoardContext = { answers: [], clues: [] },
): Draft[] {
  const singular = (text: string) => text.split(' ').map(word => word.replace(/(?<=[^s])s$/, '')).join(' ');
  const categoryWords = new Set(normalized(name).split(' ').map(singular));
  const restatesCategory = (key: string) => singular(key).split(' ').every(word => categoryWords.has(word));
  // A board answer that restates the category ("Coffee" in Coffee) is named by every on-topic clue, so it cannot count.
  const boardAnswers = board.answers.map(normalized).filter(key => key.length >= 4 && !restatesCategory(key));
  const boardClues = board.clues.map(clue => ` ${normalized(clue)} `);
  // "This Hannah Montana star..." next to a kept "Hannah Montana" answer, or the reverse, gives one item away.
  const cuesBoard = (clue: string, key: string) => {
    const text = ` ${normalized(clue)} `;
    return boardAnswers.some(answer => text.includes(` ${answer} `)) || boardClues.some(other => other.includes(` ${key} `));
  };
  // "Streaming television" from the page of that name, for "Streaming Shows": the category's own concept, not an instance of it.
  const namesConcept = (key: string, passage: Passage) => profile.scope !== 'entity' && key === normalized(passage.title) &&
    singular(key).split(' ').some(word => categoryWords.has(word));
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
        normalized(cleanClue).includes(key) || evidence.length < 20 || STALE_CLUE.test(cleanClue) || LIST_CLUE.test(cleanClue) ||
        restatesCategory(key) || namesConcept(key, passage) || cuesBoard(cleanClue, key) || screenQuestion({ clue: cleanClue, answer: cleanAnswer }) ||
        !withinTimeRange({ clue: cleanClue, answer: cleanAnswer }, profile.timeConstraint) ||
        !normalized(passage.text).includes(normalized(evidence)) || !normalized(evidence).includes(key)) continue;
    answers.add(key);
    drafts.push({ clue: cleanClue, answer: cleanAnswer, passage, evidence, percentCorrect: Math.round(percentCorrect) });
  }
  return drafts;
}

/** True when `a`'s clue names `b`'s answer, which would give `b` away on the same board. */
function cues(a: Draft, b: Draft): boolean {
  return ` ${normalized(a.clue)} `.includes(` ${normalized(b.answer)} `);
}

/**
 * The largest set of drafts that cannot give each other away, picking the draft with the fewest live conflicts
 * first. Taking drafts in order would keep "Blackpink" and then reject every "This Blackpink song..." clue.
 */
function compatibleDrafts(drafts: readonly Draft[]): Draft[] {
  const conflicts = drafts.map((a, i) => drafts.flatMap((b, j) => i !== j &&
    (cues(a, b) || cues(b, a) || normalized(a.answer) === normalized(b.answer)) ? [j] : []));
  const open = new Set(drafts.keys());
  const chosen: number[] = [];
  const live = (index: number) => conflicts[index].filter(other => open.has(other)).length;
  while (open.size) {
    let best = -1;
    for (const index of open) if (best < 0 || live(index) < live(best)) best = index;
    chosen.push(best);
    open.delete(best);
    for (const other of conflicts[best]) open.delete(other);
  }
  return chosen.sort((a, b) => a - b).map(index => drafts[index]);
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

const VERDICT_PAIR = /(\d+)[^[\]{}\d]{0,40}?\b(true|false)\b/g;

/**
 * Reads the verifier's approvals. Nova does not always keep the requested [index, true] shape, so
 * this also accepts {index, <flag>} objects, bare verdicts in input order, and near-JSON lines.
 */
export function approvedDrafts(reply: string, count: number): Set<number> {
  const approved = new Set<number>();
  const yes = (value: unknown) => value === true || value === 'true';
  const add = (index: unknown, verdict: unknown) => {
    if (Number.isInteger(index) && (index as number) >= 0 && (index as number) < count && yes(verdict)) approved.add(index as number);
  };
  let rows: unknown;
  try {
    rows = extractJson(reply, '[');
  } catch (error) {
    if (!(error instanceof ModelResponseError)) throw error;
    const start = reply.indexOf('[');
    for (const [, index, verdict] of reply.slice(Math.max(0, start)).matchAll(VERDICT_PAIR)) add(Number(index), verdict);
    return approved;
  }
  if (!Array.isArray(rows)) return approved;
  const bare = rows.length === count && rows.every(row => typeof row === 'boolean' || row === 'true' || row === 'false');
  rows.forEach((row, position) => {
    if (Array.isArray(row) && row.length === 2) add(row[0], row[1]);
    else if (row && typeof row === 'object') {
      const { index, ...rest } = row as Record<string, unknown>;
      const flags = Object.values(rest).filter(value => typeof value === 'boolean' || value === 'true' || value === 'false');
      if (flags.length === 1) add(index, flags[0]);
    } else if (bare) add(position, row);
  });
  return approved;
}

/** Jev's per-draft fact and fit checks, or undefined when Jev is not configured or fails (the text model then verifies). */
async function jevVerified(
  model: ModelClient, name: string, profile: SeedProfile, cited: readonly Passage[], drafts: readonly Draft[],
): Promise<Set<number> | undefined> {
  if (!model.decisions) return undefined;
  try {
    return await decideVerified(model.decisions, categoryState(name, profile, profile.description), profile.modern === true,
      cited, drafts.map(draft => ({ clue: draft.clue, answer: draft.answer, passage: cited.indexOf(draft.passage) + 1 })));
  } catch (error) {
    console.warn('Jev fact check failed; using the text model', { error: error instanceof Error ? error.message : error });
    return undefined;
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
  options: {
    /** Answers no draft may repeat. */
    forbiddenAnswers?: readonly string[];
    /** Answers on the board that a draft's clue must not name; defaults to `forbiddenAnswers`. */
    boardAnswers?: readonly string[];
    /** Clues already on the board; drafts that name or are named by them are dropped. */
    boardClues?: readonly string[];
    difficulty?: Difficulty;
    random?: () => number;
    maxAttempts?: number;
    passages?: readonly Passage[];
  } = {},
): Promise<GroundedResult> {
  if (!values.length) return { selected: [], reserves: [] };
  const { name, profile } = category;
  const targets = TARGET_PERCENT[options.difficulty ?? 'party'];
  const passages = options.passages ?? await gatherPassages(wikipedia, name, profile, options.random);
  if (!passages.length) return { selected: [], reserves: [], empty: 'no-passages' };
  const brief = categoryBrief(name, profile);
  const approvedPool: Draft[] = [];
  let verified: Draft[] = [];
  let drafted = 0;
  const used = new Set((options.forbiddenAnswers ?? []).map(normalized));
  const board = { answers: options.boardAnswers ?? options.forbiddenAnswers ?? [], clues: options.boardClues ?? [] };
  // Ask for extras so the board audit has reserves to swap in when it drops an enemy item.
  const wanted = values.length + 3;
  for (let attempt = 0; attempt < (options.maxAttempts ?? 2) && verified.length < wanted; attempt++) {
    const count = Math.min(12, 2 * (wanted - verified.length) + 1);
    const request = {
      count, percentCorrectTargets: values.map(value => targets[value]), avoidAnswers: [...used].slice(0, 40),
      passages: passages.map((passage, index) =>
        ({ number: index + 1, title: passage.title, section: passage.heading, text: passage.text })),
    };
    let drafts: Draft[];
    let verdictReply: string;
    let approved: Set<number> | undefined;
    try {
      drafts = screenDrafts(extractJson(await model.converse(WRITE_SYSTEM,
        `${brief}\n\nINPUT:\n${JSON.stringify(request)}\n\nNow output exactly ${count} questions as a JSON array, each with a different answer, ` +
        'drawing on as many different passages as possible.', { maxTokens: 300 * count + 300 }), '['), passages, used, name, profile, board);
      if (!drafts.length) continue;
      drafted += drafts.length;
      // The verifier sees each cited passage once, so it can check details beyond the single evidence sentence.
      const cited = [...new Set(drafts.map(draft => draft.passage))];
      approved = await jevVerified(model, name, profile, cited, drafts);
      verdictReply = approved ? '' : await model.converse(VERIFY_SYSTEM,
        `${brief}\n\nPASSAGES:\n${JSON.stringify(cited.map((passage, index) => ({ passage: index + 1, title: passage.title, text: passage.text })))}` +
        `\n\nITEMS:\n${JSON.stringify(drafts.map((draft, index) =>
          ({ index, passage: cited.indexOf(draft.passage) + 1, clue: draft.clue, answer: draft.answer, evidence: draft.evidence })))}` +
        '\n\nNow output only the JSON array of verdicts.',
      { maxTokens: 24 * drafts.length + 100 });
    } catch (error) {
      if (error instanceof ModelResponseError) continue;
      throw error;
    }
    const verdicts = approved ?? approvedDrafts(verdictReply, drafts.length);
    drafts.forEach((draft, index) => {
      used.add(normalized(draft.answer));
      if (verdicts.has(index)) approvedPool.push(draft);
    });
    verified = compatibleDrafts(approvedPool);
  }
  if (!verified.length) return { selected: [], reserves: [], empty: drafted ? 'none-approved' : 'no-drafts', passages };
  await blendPageviews(wikipedia, verified);
  const assignment = assignSlots(values.length, verified.length + values.length, (slot, index) =>
    index >= verified.length ? 10_000 : Math.abs(verified[index].percentCorrect - targets[values[slot]]));
  if (!assignment) return { selected: [], reserves: [], passages };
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
  return { selected, reserves, passages };
}
