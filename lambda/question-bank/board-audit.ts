import { extractJson, ModelClient } from './bedrock';
import { decideAudit } from './decisions';

export interface AuditItem {
  /** Unique slot key, e.g. "<category>|<value>"; reserves are looked up by it. */
  key: string;
  group: string;
  value: number;
  clue: string;
  answer: string;
  aliases?: readonly string[];
  /** Questions the player wrote or kept: checked against, never replaced. */
  locked?: boolean;
  /** Verified against a cited source, so a model "wrong" verdict from its own, possibly older knowledge is ignored. */
  sourced?: boolean;
}

export type AuditReason = 'answer-leak' | 'duplicate-answer' | 'repeated-subject' | 'gives-away' | 'ambiguous' |
  'unclear-type' | 'subjective' | 'wrong' | 'off-category';

export interface AuditFlag {
  key: string;
  reason: AuditReason;
  other?: string;
  detail?: string;
}

const MODEL_REASONS = new Set<AuditReason>(['gives-away', 'ambiguous', 'unclear-type', 'subjective', 'wrong', 'off-category']);
const SUFFIX = /\s+(?:jr|sr|ii|iii|iv)\.?$/i;
// Capitalised words that are grammar or calendar terms rather than subjects.
const NOT_SUBJECTS = new Set(('this these that those which what who whom whose where when why how in on at of for from by with ' +
  'the a an and or but it its he she they his her their him them we our you your i mr mrs ms dr st no yes one two three ' +
  'january february march april may june july august september october november december ' +
  'monday tuesday wednesday thursday friday saturday sunday name according during after before').split(' '));
const COMMON_SURNAMES_AS_WORDS = new Set(['king', 'young', 'brown', 'white', 'green', 'black', 'gray', 'grey', 'stone', 'rose',
  'wood', 'hill', 'park', 'bell', 'little', 'long', 'love', 'may', 'price', 'rich', 'west', 'north', 'south', 'east', 'cook',
  'baker', 'smith', 'turner', 'carter', 'miller', 'hunter', 'fisher', 'mason', 'banks', 'ford', 'house', 'washington', 'lincoln',
  'jackson', 'jordan', 'paris', 'london', 'york', 'jersey', 'states', 'city', 'island', 'river', 'lake', 'mountain', 'street']);

const RESTATES_CATEGORY = 'answer restates the category';

export function normalize(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function answerKeysOf(item: { answer: string; aliases?: readonly string[] }): string[] {
  return [item.answer, ...(item.aliases ?? [])]
    .map(text => normalize(text.replace(SUFFIX, '')).replace(/^(the|a|an) /, ''))
    .filter(key => key.length >= 3);
}

/**
 * Keys whose presence in another clue gives this answer away: the answer, aliases and a person's surname.
 * Titles ("Homecoming: The Live Album") have no surname, and a last name shared with the category
 * ("Lily Potter" under Harry Potter) appears in many fair clues.
 */
function leakKeys(item: { answer: string; aliases?: readonly string[] }, groupWords: ReadonlySet<string>): string[] {
  const keys = answerKeysOf(item);
  const words = item.answer.replace(SUFFIX, '').trim().split(/\s+/);
  const nameLike = !/[:\d]/.test(item.answer) && words.slice(1).every(word => !CONNECTORS.has(word.toLowerCase()));
  if (nameLike && words.length >= 2 && words.length <= 4 && words.every(word => /^\p{Lu}/u.test(word))) {
    const surname = normalize(words[words.length - 1]);
    if (surname.length >= 4 && !COMMON_SURNAMES_AS_WORDS.has(surname) && !groupWords.has(surname)) keys.push(surname);
  }
  return [...new Set(keys)];
}

const CONNECTORS = new Set(['of', 'the', 'de', 'and', '&']);
const contains = (haystack: string, needle: string) => ` ${haystack} `.includes(` ${needle} `);
const SIMILAR_CLUES = 0.6;
// Overlap between very short clues says nothing about templating.
const MIN_CONTENT_WORDS = 4;

/** Clue words that carry meaning, without the clue's own answer, for spotting templated near-duplicates. */
function contentWords(clue: string, answer: string): Set<string> {
  const own = new Set(answer.split(' '));
  return new Set(clue.split(' ').filter(word => word.length > 2 && !NOT_SUBJECTS.has(word) && !own.has(word)));
}

function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size < MIN_CONTENT_WORDS || b.size < MIN_CONTENT_WORDS) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / (a.size + b.size - shared);
}

/** Capitalised names in a clue, plus the answer itself, ignoring words from the category's own name. */
function subjects(item: AuditItem, groupWords: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const sentences = item.clue.split(/(?<=[.!?:;"“”])\s+/);
  for (const sentence of sentences) {
    const raw = sentence.split(/\s+/);
    const tokens = raw.map(token => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''));
    let run: string[] = [];
    let start = -1;
    const flush = () => {
      while (run.length && CONNECTORS.has(run[run.length - 1].toLowerCase())) run.pop();
      // A lone capitalised word opening a sentence is usually just grammar ("Known as...").
      if (run.length && !(start === 0 && run.length === 1)) {
        const phrase = normalize(run.join(' '));
        if (phrase.length >= 4 && !phrase.split(' ').every(word => groupWords.has(word) || NOT_SUBJECTS.has(word))) found.add(phrase);
      }
      run = [];
      start = -1;
    };
    tokens.forEach((token, index) => {
      if (/^\p{Lu}/u.test(token) && !NOT_SUBJECTS.has(token.toLowerCase())) {
        if (!run.length) start = index;
        run.push(token);
      } else if (run.length && CONNECTORS.has(token.toLowerCase())) run.push(token);
      else flush();
      // "In The Hunger Games, Katniss..." holds two names: punctuation ends a run.
      if (run.length && /[,;:()]["'”’]?$/.test(raw[index])) flush();
    });
    flush();
  }
  const answer = normalize(item.answer.replace(SUFFIX, '')).replace(/^(the|a|an) /, '');
  if (answer.length >= 4 && !answer.split(' ').every(word => groupWords.has(word))) found.add(answer);
  return found;
}

/**
 * Enemy-item checks that need no model: an answer (or a person's surname) appearing in another clue,
 * the same answer twice, and the same subject repeated within a category or across the board.
 */
export function deterministicAudit(
  items: readonly AuditItem[], limits: { perGroup: number; perBoard: number } = { perGroup: 1, perBoard: 2 },
): AuditFlag[] {
  const flags: AuditFlag[] = [];
  const flagged = new Set<string>();
  // Flag the replaceable item of a pair, preferring the later one so earlier picks stay stable.
  const flag = (a: number, b: number, reason: AuditReason, detail: string) => {
    const [first, second] = a < b ? [items[a], items[b]] : [items[b], items[a]];
    const target = !second.locked ? second : !first.locked ? first : undefined;
    if (!target || flagged.has(target.key)) return;
    flagged.add(target.key);
    flags.push({ key: target.key, reason, other: target === second ? first.key : second.key, detail });
  };
  const groupWords = new Map<string, Set<string>>();
  for (const item of items) {
    if (!groupWords.has(item.group)) {
      const words = normalize(item.group).split(' ');
      const variants = words.flatMap(word => [
        word,
        ...(word.endsWith('ies') && word.length > 4 ? [word.slice(0, -3) + 'y'] : []),
        ...(word.endsWith('es') && word.length > 4 ? [word.slice(0, -2)] : []),
        ...(word.endsWith('s') && word.length > 3 ? [word.slice(0, -1)] : []),
      ]);
      groupWords.set(item.group, new Set(variants));
    }
  }
  // An answer that is the category itself ("Olympic Games" under Olympic Games) is given away by the board
  // and would otherwise look leaked by every fair clue that names the category.
  const restating = new Set<number>();
  items.forEach((item, index) => {
    const words = answerKeysOf(item)[0]?.split(' ') ?? [];
    if (!item.locked && words.length && words.every(word => groupWords.get(item.group)!.has(word))) {
      restating.add(index);
      flagged.add(item.key);
      flags.push({ key: item.key, reason: 'answer-leak', detail: RESTATES_CATEGORY });
    }
  });
  const clues = items.map(item => normalize(item.clue));
  const answers = items.map(answerKeysOf);
  const leaks = items.map(item => leakKeys(item, groupWords.get(item.group)!));
  const fullAnswers = items.map(item => normalize(item.answer));
  const clueWords = items.map((item, index) => contentWords(clues[index], fullAnswers[index]));
  for (let a = 0; a < items.length; a++) {
    for (let b = 0; b < items.length; b++) {
      if (a === b || restating.has(a) || restating.has(b)) continue;
      // "Adams" and "John Adams" are the same answer for players even though the strings differ.
      if (b > a && (answers[a].some(key => answers[b].includes(key)) ||
          leaks[a].some(key => contains(fullAnswers[b], key)) || leaks[b].some(key => contains(fullAnswers[a], key)))) {
        flag(a, b, 'duplicate-answer', items[a].answer);
        continue;
      }
      const leaked = leaks[a].find(key => contains(clues[b], key));
      if (leaked) flag(a, b, 'answer-leak', leaked);
      else if (b > a && items[a].group === items[b].group && similarity(clueWords[a], clueWords[b]) >= SIMILAR_CLUES) {
        flag(a, b, 'repeated-subject', 'near-identical clues');
      }
    }
  }
  const seen = new Map<string, number[]>();
  items.forEach((item, index) => {
    for (const subject of subjects(item, groupWords.get(item.group)!)) {
      const list = seen.get(subject) ?? [];
      const sameGroup = list.filter(other => items[other].group === item.group);
      if (sameGroup.length >= limits.perGroup) flag(sameGroup[0], index, 'repeated-subject', subject);
      else if (list.length >= limits.perBoard) flag(list[0], index, 'repeated-subject', subject);
      list.push(index);
      seen.set(subject, list);
    }
  });
  return flags;
}

const AUDIT_SYSTEM = `You review a Jeopardy-style board before it is played. Items are grouped by category.
Flag an item only for a clear problem:
- "gives-away": its clue reveals or strongly hints at another item's answer, or two items test the same fact or answer;
- "ambiguous": more than one answer is correct, it asks for one of several things, or it asks for two things;
- "unclear-type": the clue does not make clear what kind of answer is wanted (for example a person versus a band);
- "subjective": it depends on opinion or loose association;
- "wrong": the answer is wrong, doubtful or outdated;
- "off-category": it does not belong in its category (including puns on a word in the category name).
Reply with a JSON array of {"id": "<item id>", "problem": "<label>", "other": "<related item id or null>"}; reply [] when the board is fine.`;

/** One model call reviewing every item together, so it can spot pairs that cue each other. */
export async function modelAudit(
  model: ModelClient, items: readonly AuditItem[], meanings: ReadonlyMap<string, string> = new Map(), timeoutMs?: number,
): Promise<AuditFlag[]> {
  if (!items.length) return [];
  if (model.decisions) {
    try {
      // Player-written pairs cannot be repaired, so they are not asked about.
      const entries = items.map(item => ({ ...item, skipPairs: item.locked
        ? new Set(items.flatMap((other, index) => other.locked ? [index] : [])) : undefined }));
      return (await decideAudit(model.decisions, entries, meanings, timeoutMs)).map(({ index, problem, other }) => {
        // A locked clue that points at another answer is kept; the item it gives away is replaced instead.
        const swap = other !== undefined && items[index].locked && !items[other].locked;
        const [target, related] = swap ? [other, index] : [index, other];
        return { key: items[target].key, reason: problem, ...(related !== undefined ? { other: items[related].key } : {}) };
      });
    } catch (error) {
      console.warn('Jev board audit failed; using the text model', { error: error instanceof Error ? error.message : error });
    }
  }
  const ids = items.map((_, index) => `i${index}`);
  const groups = [...new Set(items.map(item => item.group))].map(group => ({
    category: group,
    ...(meanings.get(group) ? { meaning: meanings.get(group) } : {}),
    items: items.flatMap((item, index) => item.group === group
      ? [{ id: ids[index], value: item.value, clue: item.clue.slice(0, 300), answer: item.answer.slice(0, 80) }] : []),
  }));
  const reply = extractJson(await model.converse(AUDIT_SYSTEM, `BOARD:\n${JSON.stringify(groups)}\n\nNow output the JSON array.`,
    { maxTokens: 40 * items.length + 100, cacheSystem: true }), '[');
  if (!Array.isArray(reply)) return [];
  const flags: AuditFlag[] = [];
  for (const row of reply) {
    if (typeof row !== 'object' || row === null) continue;
    const { id, problem, other } = row as Record<string, unknown>;
    const index = ids.indexOf(String(id));
    if (index < 0 || !MODEL_REASONS.has(problem as AuditReason)) continue;
    const otherIndex = ids.indexOf(String(other));
    flags.push({ key: items[index].key, reason: problem as AuditReason, ...(otherIndex >= 0 ? { other: items[otherIndex].key } : {}) });
  }
  return flags;
}

export interface AuditOutcome<T extends AuditItem> {
  items: T[];
  /** Flagged items with no acceptable reserve; dropped or kept per `onUnresolved`. */
  unresolved: T[];
  flags: AuditFlag[];
  swapped: number;
  modelChecked: boolean;
}

export interface AuditOptions {
  model?: ModelClient;
  modelTimeoutMs?: number;
  meanings?: ReadonlyMap<string, string>;
  /** "drop" leaves the slot empty (category fill); "keep" plays the original (full boards). */
  onUnresolved: 'drop' | 'keep';
}

async function timedModelAudit(items: readonly AuditItem[], options: AuditOptions): Promise<AuditFlag[] | undefined> {
  if (!options.model) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      modelAudit(options.model, items, options.meanings, options.modelTimeoutMs ?? 8000),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), options.modelTimeoutMs ?? 8000); }),
    ]);
  } catch (error) {
    console.warn('Board audit model call failed; using deterministic checks only', { error: error instanceof Error ? error.message : error });
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Audits a board or category and swaps flagged items for reserves of the same slot. */
export async function auditAndRepair<T extends AuditItem>(
  items: readonly T[], reserves: ReadonlyMap<string, readonly T[]>, options: AuditOptions,
): Promise<AuditOutcome<T>> {
  const started = Date.now();
  const budget = options.modelTimeoutMs ?? 8000;
  const modelFlags = await timedModelAudit(items, options);
  const trusted = (flag: AuditFlag, list: readonly AuditItem[] = items) => {
    const item = list.find(candidate => candidate.key === flag.key);
    return !item?.locked && !(item?.sourced && flag.reason === 'wrong');
  };
  const fixed = deterministicAudit(items);
  // An answer that restates the category ("Coffee" in Coffee) is replaced anyway; every on-topic clue "names" it,
  // so model pair flags against it would also throw out the fair clues around it.
  const restated = new Set(fixed.filter(flag => flag.detail === RESTATES_CATEGORY).map(flag => flag.key));
  const flags = [...fixed, ...(modelFlags ?? []).filter(flag => trusted(flag) && !(flag.other && restated.has(flag.other)))];
  const current = [...items];
  const used = new Set(items.map(item => `${item.key}\u0000${item.clue}`));
  const unresolved: T[] = [];
  const swappedKeys = new Set<string>();
  const involves = (list: readonly AuditItem[], key: string) =>
    deterministicAudit(list).some(flag => flag.key === key || flag.other === key);
  const hard = new Set(flags.filter(flag => flag.reason !== 'repeated-subject').map(flag => flag.key));
  for (const key of new Set(flags.map(flag => flag.key))) {
    const position = current.findIndex(item => item.key === key);
    if (position < 0 || current[position].locked) continue;
    const original = current[position];
    const others = current.filter((_, index) => index !== position);
    const replacement = (reserves.get(key) ?? []).find(candidate => {
      if (used.has(`${candidate.key}\u0000${candidate.clue}`)) return false;
      return !involves([...others, { ...candidate, key }], key);
    });
    if (replacement) {
      used.add(`${replacement.key}\u0000${replacement.clue}`);
      current[position] = { ...replacement, key };
      swappedKeys.add(key);
    } else if (hard.has(key)) {
      unresolved.push(original);
      if (options.onUnresolved === 'drop') current.splice(position, 1);
    }
  }
  // The re-check of swapped items shares the original time budget.
  const remaining = budget - (Date.now() - started);
  if (swappedKeys.size && modelFlags && remaining >= 1500) {
    const recheck = await timedModelAudit(current, { ...options, modelTimeoutMs: remaining });
    for (const flag of recheck ?? []) {
      if (!swappedKeys.has(flag.key) || !trusted(flag, current)) continue;
      flags.push(flag);
      const position = current.findIndex(item => item.key === flag.key);
      if (position >= 0 && options.onUnresolved === 'drop') unresolved.push(...current.splice(position, 1));
      swappedKeys.delete(flag.key);
    }
  }
  return { items: current, unresolved, flags, swapped: swappedKeys.size, modelChecked: modelFlags !== undefined };
}
