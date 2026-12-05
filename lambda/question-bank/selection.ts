import { randomInt } from 'crypto';
import { QuestionRecord } from './records';

export type QuestionValue = 100 | 200 | 300 | 400 | 500;
export const QUESTION_VALUES: readonly QuestionValue[] = [100, 200, 300, 400, 500];

/** Party (default) plays easier than classic Jeopardy for casual groups. */
export type Difficulty = 'party' | 'classic';
export const DIFFICULTIES: readonly Difficulty[] = ['party', 'classic'];

/** Bank difficulty band to draw from for a board value: party uses the next easier band. */
export function bandFor(value: QuestionValue, difficulty: Difficulty = 'party'): QuestionValue {
  return difficulty === 'party' ? Math.max(100, value - 100) as QuestionValue : value;
}

/** Board value a bank band plays at; the inverse of `bandFor`. */
export function valueForBand(band: QuestionValue, difficulty: Difficulty = 'party'): QuestionValue {
  return difficulty === 'party' ? Math.min(500, band + 100) as QuestionValue : band;
}

/**
 * Ranking adjustment (lower ranks first) from a question's era and audience labels. Party favours post-2000
 * and pop-culture knowledge and pushes specialist questions to the back; classic ignores the labels.
 */
export function partyPenalty(question: { era?: number; audience?: string }, difficulty: Difficulty = 'party'): number {
  if (difficulty !== 'party') return 0;
  return (question.audience === 'specialist' ? 1 : 0) -
    (question.era !== undefined && question.era >= 2000 ? 0.5 : 0) -
    (question.audience === 'pop-culture' ? 0.25 : 0);
}

export interface Candidate {
  question: QuestionRecord;
  categoryId: string;
  value: QuestionValue;
  globalLastUsedAt?: number;
  participantLastUsedAt?: number;
}

export interface SelectedQuestions {
  questions: Candidate[];
  repeatedParticipantHistory: boolean;
}

export class QuestionShortageError extends Error {
  constructor(readonly missingValues: QuestionValue[]) {
    super(`Insufficient unique questions for values: ${missingValues.join(', ')}`);
    this.name = 'QuestionShortageError';
  }
}

function minimumHistoryRepeats(pools: readonly Candidate[][], start: number, used: ReadonlySet<string>): number {
  const slots = pools.slice(start);
  const ids = [...new Set(slots.flatMap(pool => pool.map(candidate => candidate.question.id))
    .filter(id => !used.has(id)))];
  const source = 0;
  const firstSlot = 1;
  const firstQuestion = firstSlot + slots.length;
  const sink = firstQuestion + ids.length;
  type Edge = { to: number; reverse: number; capacity: number; cost: number };
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  function addEdge(from: number, to: number, cost: number): void {
    const forward: Edge = { to, reverse: graph[to].length, capacity: 1, cost };
    const backward: Edge = { to: from, reverse: graph[from].length, capacity: 0, cost: -cost };
    graph[from].push(forward);
    graph[to].push(backward);
  }
  const positions = new Map(ids.map((id, index) => [id, firstQuestion + index]));
  slots.forEach((pool, index) => {
    addEdge(source, firstSlot + index, 0);
    for (const candidate of pool) {
      const position = positions.get(candidate.question.id);
      if (position !== undefined) addEdge(firstSlot + index, position, candidate.participantLastUsedAt === undefined ? 0 : 1);
    }
  });
  ids.forEach((_, index) => addEdge(firstQuestion + index, sink, 0));
  let cost = 0;
  for (let flow = 0; flow < slots.length; flow++) {
    const distance = Array<number>(graph.length).fill(Infinity);
    const previousNode = Array<number>(graph.length).fill(-1);
    const previousEdge = Array<number>(graph.length).fill(-1);
    const inQueue = Array<boolean>(graph.length).fill(false);
    const queue = [source];
    distance[source] = 0;
    inQueue[source] = true;
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head];
      inQueue[node] = false;
      graph[node].forEach((edge, index) => {
        const next = distance[node] + edge.cost;
        if (edge.capacity && next < distance[edge.to]) {
          distance[edge.to] = next;
          previousNode[edge.to] = node;
          previousEdge[edge.to] = index;
          if (!inQueue[edge.to]) {
            inQueue[edge.to] = true;
            queue.push(edge.to);
          }
        }
      });
    }
    if (!Number.isFinite(distance[sink])) return Infinity;
    cost += distance[sink];
    for (let node = sink; node !== source; node = previousNode[node]) {
      const edge = graph[previousNode[node]][previousEdge[node]];
      edge.capacity = 0;
      graph[node][edge.reverse].capacity = 1;
    }
  }
  return cost;
}

export function selectQuestions(
  candidates: readonly Candidate[],
  categoryId: string,
  values: readonly QuestionValue[],
  options: {
    excludedIds?: ReadonlySet<string>;
    randomIndex?: (upperExclusive: number) => number;
  } = {},
): SelectedQuestions {
  if (!categoryId.trim()) throw new Error('categoryId is required');
  if (new Set(values).size !== values.length || values.some(value => !QUESTION_VALUES.includes(value))) {
    throw new Error('Question values must be valid and unique');
  }
  return selectQuestionSlots(candidates, values.map(value => ({ categoryId, value })), options);
}

export function selectQuestionSlots(
  candidates: readonly Candidate[],
  slots: readonly { categoryId: string; value: QuestionValue }[],
  options: {
    excludedIds?: ReadonlySet<string>;
    randomIndex?: (upperExclusive: number) => number;
  } = {},
): SelectedQuestions {
  if (slots.some(slot => !slot.categoryId.trim() || !QUESTION_VALUES.includes(slot.value)) ||
      new Set(slots.map(slot => JSON.stringify([slot.categoryId, slot.value]))).size !== slots.length) {
    throw new Error('Question slots must be valid and unique');
  }
  const randomIndex = options.randomIndex ?? (upper => randomInt(upper));
  const excluded = options.excludedIds ?? new Set<string>();
  const participantRank = (candidate: Candidate) => candidate.participantLastUsedAt ?? Number.NEGATIVE_INFINITY;
  const globalRank = (candidate: Candidate) => candidate.globalLastUsedAt ?? Number.NEGATIVE_INFINITY;
  const pools: Candidate[][] = [];
  for (const { categoryId, value } of slots) {
    const seen = new Set<string>();
    const pool = candidates.filter(candidate => {
      if (candidate.categoryId !== categoryId || candidate.value !== value ||
          excluded.has(candidate.question.id) || seen.has(candidate.question.id)) return false;
      seen.add(candidate.question.id);
      return true;
    });
    pool.sort((a, b) => {
      const participantA = participantRank(a);
      const participantB = participantRank(b);
      if (participantA !== participantB) return participantA < participantB ? -1 : 1;
      const globalA = globalRank(a);
      const globalB = globalRank(b);
      return globalA === globalB ? 0 : globalA < globalB ? -1 : 1;
    });
    for (let start = 0; start < pool.length;) {
      let end = start + 1;
      while (end < pool.length && participantRank(pool[end]) === participantRank(pool[start]) &&
          globalRank(pool[end]) === globalRank(pool[start])) end++;
      for (let i = end - 1; i > start; i--) {
        const index = randomIndex(i - start + 1);
        if (!Number.isInteger(index) || index < 0 || index > i - start) {
          throw new Error('randomIndex returned an invalid index');
        }
        [pool[i], pool[start + index]] = [pool[start + index], pool[i]];
      }
      start = end;
    }
    pools.push(pool);
  }
  const missing = slots.filter((_, index) => pools[index].length === 0).map(slot => slot.value);
  if (missing.length) throw new QuestionShortageError(missing);

  const selected: Candidate[] = [];
  const used = new Set<string>();
  function canFillRemaining(start: number, allowParticipantHistory: boolean): boolean {
    const assigned = new Map<string, number>();
    function assign(slotIndex: number, visited: Set<string>): boolean {
      for (const candidate of pools[slotIndex]) {
        const id = candidate.question.id;
        if (used.has(id) || visited.has(id) ||
            (!allowParticipantHistory && candidate.participantLastUsedAt !== undefined)) continue;
        visited.add(id);
        const prior = assigned.get(id);
        if (prior === undefined || assign(prior, visited)) {
          assigned.set(id, slotIndex);
          return true;
        }
      }
      return false;
    }
    return slots.every((_, index) => index < start || assign(index, new Set<string>()));
  }
  const allowParticipantHistory = !canFillRemaining(0, false);
  if (allowParticipantHistory && !canFillRemaining(0, true)) {
    throw new QuestionShortageError(slots.map(slot => slot.value));
  }
  let repeatsRemaining = allowParticipantHistory ? minimumHistoryRepeats(pools, 0, used) : 0;
  for (let index = 0; index < slots.length; index++) {
    let chosen: Candidate | undefined;
    for (const candidate of pools[index]) {
      const id = candidate.question.id;
      if (used.has(id) || (!allowParticipantHistory && candidate.participantLastUsedAt !== undefined)) continue;
      used.add(id);
      const repeatCost = candidate.participantLastUsedAt === undefined ? 0 : 1;
      const canChoose = allowParticipantHistory
        ? repeatCost + minimumHistoryRepeats(pools, index + 1, used) === repeatsRemaining
        : canFillRemaining(index + 1, false);
      if (canChoose) {
        chosen = candidate;
        repeatsRemaining -= repeatCost;
        break;
      }
      used.delete(id);
    }
    if (!chosen) throw new QuestionShortageError(slots.map(slot => slot.value));
    selected.push(chosen);
  }
  return {
    questions: selected,
    repeatedParticipantHistory: selected.some(candidate => candidate.participantLastUsedAt !== undefined),
  };
}
