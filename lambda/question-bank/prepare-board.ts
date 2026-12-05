import { randomInt } from 'crypto';
import { auditAndRepair, AuditItem } from './board-audit';
import { ModelClient } from './bedrock';
import { BankCategory, BoardShortageError, categoryNameKey, GeneratedCategory, generateBoard } from './generate';
import { Candidate, Difficulty, QuestionValue, QUESTION_VALUES } from './selection';

export interface BoardBank {
  categories(): Promise<BankCategory[]>;
  candidates(
    category: BankCategory, values: readonly QuestionValue[], userIds: readonly string[], difficulty?: Difficulty,
  ): Promise<Candidate[]>;
  readonly auditModel?: ModelClient;
}

export interface PrepareBoardOptions {
  difficulty?: Difficulty;
  /** Time allowed for the model audit; the deterministic audit always runs. */
  auditTimeoutMs?: number;
}

type BoardSlot = AuditItem & { candidate: Candidate };

/**
 * Checks a finished board for clues that give away other answers, repeated answers or subjects,
 * and ambiguous clues, swapping flagged clues for unused candidates of the same category. A board
 * always keeps 25 clues: an unrepairable flag keeps the original rather than leave a hole.
 */
async function auditBoard(
  categories: GeneratedCategory[], candidates: readonly Candidate[], model: ModelClient | undefined, timeoutMs: number,
): Promise<{ categories: GeneratedCategory[]; flags: number; swapped: number }> {
  const items: BoardSlot[] = categories.flatMap(({ category, selected }) => selected.map(candidate => ({
    key: `${category.slug}:${candidate.value}`, group: category.slug, value: candidate.value,
    clue: candidate.question.clue, answer: candidate.question.answer, aliases: candidate.question.aliases, candidate,
  })));
  const onBoard = new Set(items.map(item => item.candidate.question.id));
  const slugByCategory = new Map(categories.map(({ category, selected }) => [selected[0]?.categoryId, category.slug]));
  const spare = candidates.filter(candidate => !onBoard.has(candidate.question.id) && candidate.participantLastUsedAt === undefined);
  const reserves = new Map(items.map(item => [item.key, spare
    .filter(candidate => slugByCategory.get(candidate.categoryId) === item.group)
    .sort((a, b) => Math.abs(a.value - item.value) - Math.abs(b.value - item.value))
    .map((candidate): BoardSlot => ({
      key: item.key, group: item.group, value: item.value, clue: candidate.question.clue, answer: candidate.question.answer,
      aliases: candidate.question.aliases, candidate: { ...candidate, value: item.value as QuestionValue },
    }))]));
  const audit = await auditAndRepair(items, reserves, {
    model, modelTimeoutMs: timeoutMs, onUnresolved: 'keep',
    meanings: new Map(categories.map(({ category }) => [category.slug, category.name])),
  });
  if (audit.flags.length) {
    console.log(JSON.stringify({
      type: 'board_audit', flags: audit.flags.map(flag => ({ reason: flag.reason, key: flag.key, other: flag.other })),
      swapped: audit.swapped, modelAudit: audit.modelChecked,
    }));
  }
  return {
    flags: audit.flags.length,
    swapped: audit.swapped,
    categories: categories.map(generated => {
      const selected = audit.items.filter(item => item.group === generated.category.slug)
        .sort((a, b) => a.value - b.value).map(item => item.candidate);
      return {
        category: {
          ...generated.category,
          questions: selected.map(({ value, question }) => ({ value, clue: question.clue, answer: question.answer })),
        },
        selected,
        repeatedParticipantHistory: selected.some(candidate => candidate.participantLastUsedAt !== undefined),
      };
    }),
  };
}

const CATEGORY_PROBE_LIMIT = 20;
const RACE_RESOLUTION = 1_000_000;
/** Extra draw weight for a fully pop-culture topic; a topic with none has weight 1. */
const POPULAR_WEIGHT = 3;
const CATEGORY_READ_CONCURRENCY = 4;

export async function prepareBoard(
  bank: BoardBank,
  historyIds: readonly string[],
  random: (upperExclusive: number) => number = randomInt,
  options: PrepareBoardOptions = {},
) {
  if (!historyIds.length || historyIds.some(id => !id.trim())) throw new Error('Invalid board history identities');
  const categories = [...await bank.categories()];
  if (categories.length < 5) throw new BoardShortageError('Not enough question bank categories');
  const versions = new Set(categories.map(category => category.id.split('#')[0]));
  if (versions.size !== 1 || categories.some(category => !/^[^#]+#[^#]+$/.test(category.id))) {
    throw new Error('Invalid question bank version');
  }
  const weighted = options.difficulty !== 'classic' && categories.some(category => category.popularShare !== undefined);
  if (weighted) {
    // Party boards favour pop-culture and modern topics: a weighted random order (exponential race).
    const keyed = categories.map(category => {
      const draw = random(RACE_RESOLUTION);
      if (!Number.isInteger(draw) || draw < 0 || draw >= RACE_RESOLUTION) throw new Error('Invalid random category index');
      return { category, key: -Math.log((draw + 1) / (RACE_RESOLUTION + 1)) / (1 + POPULAR_WEIGHT * (category.popularShare ?? 0)) };
    });
    keyed.sort((a, b) => a.key - b.key);
    keyed.forEach((item, position) => { categories[position] = item.category; });
  } else {
    for (let i = categories.length - 1; i > 0; i--) {
      const index = random(i + 1);
      if (!Number.isInteger(index) || index < 0 || index > i) throw new Error('Invalid random category index');
      [categories[i], categories[index]] = [categories[index], categories[i]];
    }
  }
  const distinct: BankCategory[] = [];
  const alternatives: BankCategory[] = [];
  const names = new Set<string>();
  for (const category of categories) {
    const key = categoryNameKey(category.name);
    if (names.has(key)) alternatives.push(category);
    else {
      names.add(key);
      distinct.push(category);
    }
  }
  const groups = new Set<string>();
  const onePerGroup = distinct.filter(category => {
    if (!category.group || groups.has(category.group)) return false;
    groups.add(category.group);
    return true;
  });
  const sampled = (onePerGroup.length >= 5 ? onePerGroup : [...distinct, ...alternatives]).slice(0, CATEGORY_PROBE_LIMIT);
  const candidates: Candidate[] = [];
  for (let offset = 0; offset < sampled.length; offset += CATEGORY_READ_CONCURRENCY) {
    const batch = sampled.slice(offset, offset + CATEGORY_READ_CONCURRENCY);
    const results = await Promise.all(batch.map(async category => {
      const found = await bank.candidates(category, QUESTION_VALUES, historyIds, options.difficulty);
      if (found.some(candidate => candidate.categoryId !== category.id)) {
        throw new Error('Question bank returned a mismatched category');
      }
      return found;
    }));
    candidates.push(...results.flat());
  }
  const board = generateBoard(sampled, candidates, random);
  const audited = await auditBoard(board.categories, candidates, bank.auditModel, options.auditTimeoutMs ?? 6000);
  return {
    board: {
      categories: audited.categories,
      repeatedParticipantHistory: audited.categories.some(category => category.repeatedParticipantHistory),
    },
    bankVersion: [...versions][0],
  };
}
