import { prepareQuickGame, QuickBank, QuickParticipant } from '../lambda/game/quick-generation';
import { quickGamePublicState } from '../lambda/game/quick-game';
import { prepareBoard } from '../lambda/question-bank/prepare-board';
import { BankCategory } from '../lambda/question-bank/generate';
import { createQuestionRecord } from '../lambda/question-bank/records';
import { Candidate, QuestionValue, QUESTION_VALUES } from '../lambda/question-bank/selection';

const categories: BankCategory[] = Array.from({ length: 5 }, (_, i) => ({
  id: `v1#c${i}`, name: `Category ${i}`, slug: `c${i}`,
}));
const participants: QuickParticipant[] = [
  { player: { id: 'one', name: 'One', score: 0, connected: true }, historyId: 'private-one' },
  { player: { id: 'two', name: 'Two', score: 0, connected: true }, historyId: 'private-two' },
];
const timing = { chooseMs: 100, buzzMs: 200, answerMs: 300 };
const candidates: Candidate[] = categories.flatMap((category, i) => QUESTION_VALUES.map(value => ({
  categoryId: category.id, value,
  question: createQuestionRecord({
    source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${i}-${value}` },
    clue: `Clue ${i} ${value}`, answer: `Secret ${i} ${value}`, aliases: [`Alias ${i} ${value}`],
  }),
})));

describe('quick game preparation', () => {
  test('selects a complete board using all participant histories without publishing secrets', async () => {
    const getCandidates = jest.fn(async (category: BankCategory, _values: readonly QuestionValue[], _ids: readonly string[]) =>
      candidates.filter(candidate => candidate.categoryId === category.id));
    const bank: QuickBank = { categories: async () => categories, candidates: getCandidates };
    const result = await prepareQuickGame(bank, 'ABCD', participants, 1000, timing, upper => upper - 1);
    expect(result.bankVersion).toBe('v1');
    expect(result.questionIds).toHaveLength(25);
    expect(new Set(result.questionIds).size).toBe(25);
    expect(result.events.map(event => event.type)).toEqual(['game_started', 'chooser_selected']);
    expect(result.session.game.board[0].questions[0].aliases).toEqual(['Alias 0 100']);
    expect(result.session.game.board[0].questions[0].revision).toBe(candidates[0].question.revision);
    expect(getCandidates).toHaveBeenCalledTimes(5);
    expect(getCandidates.mock.calls[0][2]).toEqual(['private-one', 'private-two']);
    const publicPayload = JSON.stringify({ state: quickGamePublicState(result.session.game), events: result.events });
    expect(publicPayload).not.toContain('Secret');
    expect(publicPayload).not.toContain('Alias');
    expect(publicPayload).not.toContain('private-one');
  });

  test('does not prepare a game with missing players, incomplete candidates, or mixed versions', async () => {
    const bank: QuickBank = { categories: async () => categories, candidates: async () => [] };
    await expect(prepareQuickGame(bank, 'ABCD', [], 1000, timing)).rejects.toThrow('participants');
    await expect(prepareQuickGame(bank, 'ABCD', participants, 1000, timing)).rejects.toThrow('complete board');
    const mixed = { ...bank, categories: async () => [...categories.slice(0, 4), { ...categories[4], id: 'v2#c4' }] };
    await expect(prepareQuickGame(mixed, 'ABCD', participants, 1000, timing)).rejects.toThrow('version');
  });

  test('reports participant-history relaxation when an old clue must be reused', async () => {
    const bank: QuickBank = {
      categories: async () => categories,
      candidates: async category => candidates.filter(candidate => candidate.categoryId === category.id)
        .map(candidate => candidate.question.id === candidates[0].question.id
          ? { ...candidate, participantLastUsedAt: 123 } : candidate),
    };
    const result = await prepareQuickGame(bank, 'ABCD', participants, 1000, timing, upper => upper - 1);
    expect(result.repeatedParticipantHistory).toBe(true);
  });

  test('prioritizes distinct category names within the bounded probe', async () => {
    const duplicates = Array.from({ length: 20 }, (_, index) => ({
      id: `v1#duplicate${index}`, slug: `duplicate${index}`, name: 'Category 0',
    }));
    const allCategories = [...duplicates, ...categories.slice(1)];
    const allCandidates = allCategories.flatMap((category, index) => QUESTION_VALUES.map(value => ({
      categoryId: category.id, value,
      question: createQuestionRecord({
        source: { dataset: 'searchqa', datasetVersion: 'fixture', recordId: `${index}-${value}` },
        clue: `Unique clue ${index} ${value}`, answer: `Unique answer ${index} ${value}`,
      }),
    })));
    const read = jest.fn(async (category: BankCategory) =>
      allCandidates.filter(candidate => candidate.categoryId === category.id));
    const result = await prepareQuickGame({ categories: async () => allCategories, candidates: read },
      'ABCD', participants, 1000, timing, upper => upper - 1);
    expect(read).toHaveBeenCalledTimes(20);
    expect(result.session.game.board.map(category => category.name))
      .toEqual(['Category 0', 'Category 1', 'Category 2', 'Category 3', 'Category 4']);
  });

  test('reads candidate categories concurrently with a bounded maximum and propagates errors', async () => {
    const moreCategories = Array.from({ length: 10 }, (_, index) =>
      ({
        ...categories[index % categories.length], id: `v1#extra${index}`, slug: `extra${index}`,
      }));
    const allCategories = [...categories, ...moreCategories];
    let active = 0;
    let maxActive = 0;
    const bank: QuickBank = {
      categories: async () => allCategories,
      candidates: async category => {
        active++;
        maxActive = Math.max(active, maxActive);
        await new Promise(resolve => setTimeout(resolve, 2));
        active--;
        return candidates.filter(candidate => candidate.categoryId === category.id);
      },
    };
    const result = await prepareQuickGame(bank, 'ABCD', participants, 1000, timing, upper => upper - 1);
    expect(result.questionIds).toHaveLength(25);
    expect(maxActive).toBe(4);
    const broken: QuickBank = { ...bank, candidates: async () => { throw new Error('database failed'); } };
    await expect(prepareQuickGame(broken, 'ABCD', participants, 1000, timing)).rejects.toThrow('database failed');
  });
});

describe('party topic weighting', () => {
  test('party boards favour topics with more pop-culture or modern questions; classic shuffles uniformly', async () => {
    // Each group has a plain topic listed before a popular one; equal random draws isolate the weighting.
    const topics: BankCategory[] = Array.from({ length: 5 }, (_, group) => [0, 1].map(popular => ({
      id: `v1#g${group}p${popular}`, name: `Topic ${group}${popular ? ' popular' : ''}`, slug: `g${group}p${popular}`,
      group: `group${group}`, popularShare: popular,
    }))).flat();
    const pool = topics.flatMap(category => QUESTION_VALUES.map(value => ({
      categoryId: category.id, value,
      question: createQuestionRecord({
        source: { dataset: 'triviaqa', datasetVersion: 'fixture', recordId: `${category.slug}-${value}` },
        clue: `Weighted clue ${category.slug} ${value}`, answer: `Weighted answer ${category.slug} ${value}`,
      }),
    })));
    const bank = {
      categories: async () => topics,
      candidates: async (category: BankCategory) => pool.filter(candidate => candidate.categoryId === category.id),
    };
    const names = async (difficulty: 'party' | 'classic') =>
      (await prepareBoard(bank, ['u'], upper => upper - 1, { difficulty })).board.categories.map(item => item.category.name);
    expect((await names('party')).every(name => name.endsWith('popular'))).toBe(true);
    expect((await names('classic')).some(name => name.endsWith('popular'))).toBe(false);
  });
});
