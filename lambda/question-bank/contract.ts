import { extractJson, ModelClient, ModelResponseError, SeedProfile } from './bedrock';
import { ANSWER_TYPES, TOPICS } from './taxonomy';
import { PageSummary, Wikipedia } from './wikipedia';

export type ClueFormat = 'standard' | 'quote-speaker' | 'definition-term' | 'title-creator' | 'description-name';
const CLUE_FORMATS: readonly ClueFormat[] = ['standard', 'quote-speaker', 'definition-term', 'title-creator', 'description-name'];

export interface TimeRange {
  from: number;
  to: number;
}

const TOPIC_IDS = new Set(TOPICS.map(topic => topic.id));
const ANSWER_TYPE_IDS = new Set<string>(ANSWER_TYPES);

/** Splits "Urban Dictionary Terms (What is the term given the definition)" into a name and a format hint. */
export function splitFormatHint(name: string): { name: string; hint?: string } {
  const match = /^(.*?)\s*\(([^()]{3,})\)\s*$/.exec(name.trim());
  if (!match || !match[1].trim()) return { name: name.trim() };
  return { name: match[1].trim(), hint: match[2].trim() };
}

/** Year or decade a category name is clearly about ("2025", "The 90s", "2010's Music"). */
export function nameTimeHint(name: string): TimeRange | undefined {
  const text = name.trim().toLowerCase();
  const year = /^(?:the\s+)?(?:year\s+)?((?:19|20)\d{2})$/.exec(text);
  if (year) return { from: Number(year[1]), to: Number(year[1]) };
  const century = /\b(1[5-9]|2[01])(?:st|nd|rd|th)[\s-]century\b/.exec(text);
  if (century) {
    const start = (Number(century[1]) - 1) * 100;
    return { from: start, to: start + 99 };
  }
  const decade = /\b(?:the\s+)?((?:19|20)\d)0['’]?s\b/.exec(text) ?? /\b(?:the\s+)?['’]?([2-9])0['’]?s\b/.exec(text);
  if (!decade) return undefined;
  const start = decade[1].length === 3 ? Number(`${decade[1]}0`) : 1900 + Number(decade[1]) * 10;
  return { from: start, to: start + 9 };
}

const YEAR = /\b(1[5-9]\d{2}|20\d{2})\b/g;

/**
 * True when the clue or answer names a year inside the range or, when it names none, when its labeled era
 * (a decade) overlaps the range. Items about other times are dropped.
 */
export function withinTimeRange(item: { clue: string; answer: string; era?: number }, range: TimeRange | undefined): boolean {
  if (!range) return true;
  const years = [...`${item.clue} ${item.answer}`.matchAll(YEAR)].map(match => Number(match[1]));
  if (years.length) return years.some(year => year >= range.from && year <= range.to);
  return item.era !== undefined && item.era <= range.to && item.era + 9 >= range.from;
}

const CONTRACT_SYSTEM = `You interpret category names typed by players of a Jeopardy-style party game, played mostly by teens and young adults. The current year is ${new Date().getUTCFullYear()}.
You get the category name, an optional format hint from the player, optional example clues already in the category, and live Wikipedia search results (title, short description, 30-day page views). Your own knowledge may be out of date: when a search result clearly matches the name (a band, show, game, app, person, meme or event), trust it over your memory.

Reply with one JSON object:
{"kind": "topic" | "wordplay",
 "scope": "subject" | "entity" | "format",
 "meaning": "<one plain sentence a player would agree with>",
 "entityTitle": "<exact title from the search results when the category is about one specific thing, else null>",
 "clueFormat": "standard" | "quote-speaker" | "definition-term" | "title-creator" | "description-name",
 "answerType": "<plain words for what every answer must be, broad enough for five varied questions; never an ANSWER_TYPES id>",
 "timeConstraint": {"from": <year>, "to": <year>} | null,
 "modern": true | false,
 "include": [<up to 5 short examples of things that belong>],
 "exclude": [<up to 4 things that look related but do not belong>],
 "searchQueries": [<2 to 4 Wikipedia article titles or searches that contain good material>],
 "topics": [<topic ids>], "answerTypes": [<answer types>]}

Rules:
- scope "entity": the name refers to one specific thing (band, group, franchise, show, film, game, app, person, team, company, event). Every question must be about that thing (its members, works, characters, history, records), never about the everyday meaning of words in its name. Answers are things connected to it (a member, song, album, character, place or event), never the entity's own name. Example: "Katseye" is the girl group, not cats or eyes; "The Hunger Games" is the Suzanne Collins franchise, not hunger or famine.
- scope "format": the name describes a kind of item or a question style rather than a subject, e.g. "Urban Dictionary Terms", "Famous Quotes", "Movie Taglines", "TikTok Trends". Questions must use real examples of those items. For slang or dictionary categories every clue gives a definition and the answer is the term itself (clueFormat "definition-term"); never ask about dictionaries, slang or language as subjects. For quotes the clue gives the quote and the answer is who said it ("quote-speaker"). For trends or memes the answer is the name of a specific trend, meme, dance, challenge or sound.
- scope "subject": an ordinary subject area ("Space", "US Presidents").
- Every qualifier in the name is a requirement and belongs in meaning: "Streaming Shows" are series first released by a streaming service such as Netflix, Disney+, Hulu or Prime Video (not any show that can be streamed); "90s Movies" are films released 1990-1999; "Pixar Villains" are villains, not heroes.
- A format hint from the player overrides your default clueFormat and answerType.
- meaning: name the specific thing, e.g. "Katseye, the Los Angeles-based girl group formed through the 2023 series Dream Academy" or "Slang terms defined on Urban Dictionary, such as rizz or delulu".
- timeConstraint: only when the name is about a year or period ("2025", "The 90s", "2010's Music"); every question must be about that range.
- modern: true when most good questions concern things from 2015 onward (recent artists, apps, trends, memes, slang, recent years).
- exclude: puns or other meanings of words in the name, and the category's own vocabulary (e.g. "the word slang itself").
- searchQueries: for an entity include entityTitle plus pages about its works or members; for slang use "Glossary of 2020s slang" or "Glossary of 2010s slang"; for trends and memes use "List of Internet phenomena" or "Cultural impact of TikTok"; for a year use pages like "2025 in music", "2025 in film", "2025 in sports"; for a broad subject prefer the overview article and include the exact titles of its most famous examples (for "K Pop": "K-pop", "BTS", "Blackpink").
- kind "wordplay" only when the category depends on the letters, sounds or form of the answers (rhymes, anagrams, "before & after", starts with a letter); otherwise "topic".
- topics: 0 to 4 ids copied exactly from TOPICS, most relevant first. answerTypes: 0 to 3 values from ANSWER_TYPES when the category implies them.

ANSWER_TYPES: ${ANSWER_TYPES.join(', ')}

TOPICS:
${TOPICS.map(topic => `${topic.id}: ${topic.label}${topic.aliases?.length ? ` (${topic.aliases.join(', ')})` : ''}`).join('\n')}`;

function texts(value: unknown, limit: number, length: number): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === 'string' && !!item.trim())
      .map(item => item.trim().slice(0, length)))].slice(0, limit)
    : [];
}

/** Parses and validates a contract reply, filling deterministic hints the model missed. */
const TYPE_WORDS: Record<string, string> = { 'tv-show': 'TV shows', 'play-musical': 'plays or musicals', 'company-brand': 'companies or brands',
  'head-of-state': 'heads of state', 'capital-city': 'capital cities', 'us-state': 'US states', 'body-of-water': 'bodies of water',
  'fictional-character': 'fictional characters', 'religious-mythological': 'religious or mythological figures',
  'food-drink': 'foods or drinks', 'chemical-element': 'chemical elements', 'sport-game': 'sports or games', 'war-battle': 'wars or battles' };

/** "work.tv-show" -> "TV shows"; "person.other" -> "people". */
function readableType(id: string): string {
  const [kind, detail = 'other'] = id.split('.');
  if (detail === 'other') return ({ person: 'people', place: 'places', work: 'works', org: 'organizations', event: 'events' } as Record<string, string>)[kind] ?? `${kind}s`;
  return TYPE_WORDS[detail] ?? `${detail.replace(/-/g, ' ')}s`;
}

export function parseContract(reply: unknown, name: string, hint: string | undefined, results: readonly PageSummary[]): SeedProfile {
  const value = reply as Record<string, unknown>;
  const meaning = typeof value?.meaning === 'string' ? value.meaning : value?.description;
  if (typeof value !== 'object' || value === null || typeof meaning !== 'string' || !meaning.trim()) {
    throw new ModelResponseError('Invalid category interpretation');
  }
  const ids = (list: unknown, allowed: Set<string>, limit: number) => texts(list, 10, 80).filter(item => allowed.has(item)).slice(0, limit);
  const scope = value.scope === 'entity' || value.scope === 'format' ? value.scope : 'subject';
  const titles = new Set(results.map(result => result.title));
  const entityTitle = typeof value.entityTitle === 'string' && titles.has(value.entityTitle) ? value.entityTitle : undefined;
  const range = value.timeConstraint as Record<string, unknown> | null | undefined;
  let timeConstraint: TimeRange | undefined;
  if (range && Number.isInteger(range.from) && Number.isInteger(range.to) &&
      (range.from as number) >= 1000 && (range.from as number) <= (range.to as number) && (range.to as number) <= 2100) {
    timeConstraint = { from: range.from as number, to: range.to as number };
  }
  if (!timeConstraint && scope !== 'entity') timeConstraint = nameTimeHint(name);
  const queries = texts(value.searchQueries, 4, 120);
  const subject = entityTitle ?? name.trim();
  const rawType = typeof value.answerType === 'string' ? value.answerType.trim().slice(0, 160) : '';
  // A taxonomy id ("work.song") as a strict rule starves broad subjects, so it becomes a readable preference.
  const typeIds = /^[a-z-]+\.[a-z.-]+(?:\s*[,/|]\s*[a-z-]+\.[a-z.-]+)*$/.test(rawType) ? rawType.split(/\s*[,/|]\s*/) : [];
  const modelType = typeIds.length
    ? `mostly ${typeIds.map(readableType).join(' or ')}; a closely tied person, character, place or fact also works`
    : rawType;
  // An entity's own type ("a girl group") would make every answer the entity itself, which is never playable.
  // A player's format hint still decides the answer type; it only gains the exclusion.
  const answerType = scope !== 'entity' ? modelType || 'a short fact'
    : hint?.trim() && modelType ? `${modelType} (never ${subject} itself)`
    : `a specific member, person, work, song, album, character, place or event connected to ${subject} (never ${subject} itself)`;
  return {
    kind: value.kind === 'wordplay' ? 'wordplay' : 'topic',
    description: meaning.trim().slice(0, 300),
    topics: ids(value.topics, TOPIC_IDS, 4),
    answerTypes: ids(value.answerTypes, ANSWER_TYPE_IDS, 3),
    scope,
    ...(entityTitle ? { entityTitle } : {}),
    clueFormat: CLUE_FORMATS.includes(value.clueFormat as ClueFormat) ? value.clueFormat as ClueFormat : 'standard',
    answerType,
    ...(timeConstraint ? { timeConstraint } : {}),
    modern: value.modern === true || (timeConstraint?.to ?? 0) >= 2018,
    include: texts(value.include, 5, 80),
    exclude: texts(value.exclude, 4, 80),
    searchQueries: entityTitle && !queries.includes(entityTitle) ? [entityTitle, ...queries].slice(0, 4) : queries,
    ...(hint ? { formatHint: hint.slice(0, 120) } : {}),
  };
}

/**
 * Reads a category name the way a player means it. Live Wikipedia search results ground names the
 * model may not know (new bands, apps, memes) before the interpretation is fixed.
 */
export async function interpretCategory(
  model: ModelClient,
  wikipedia: Wikipedia | undefined,
  rawName: string,
  examples: readonly { clue: string; answer: string }[] = [],
): Promise<SeedProfile> {
  const { name, hint } = splitFormatHint(rawName);
  let results: PageSummary[] = [];
  if (wikipedia) {
    try {
      results = await wikipedia.search(name, 8);
    } catch (error) {
      console.warn('Wikipedia search for category interpretation failed', { error: error instanceof Error ? error.message : error });
    }
  }
  const input = {
    name: name.slice(0, 80),
    ...(hint ? { formatHint: hint.slice(0, 120) } : {}),
    examples: examples.slice(0, 4).map(example => ({ clue: example.clue.slice(0, 200), answer: example.answer.slice(0, 60) })),
    wikipediaResults: results.map(result => ({ title: result.title, description: result.description, views30d: result.views })),
  };
  const reply = extractJson(await model.converse(CONTRACT_SYSTEM,
    `CATEGORY:\n${JSON.stringify(input)}\n\nNow output the JSON object.`, { maxTokens: 600, cacheSystem: true }), '{');
  return parseContract(reply, name, hint, results);
}
