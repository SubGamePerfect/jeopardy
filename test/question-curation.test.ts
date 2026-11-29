import { curateQuestions, CurationInput } from '../lambda/question-bank/curation';
import { DatasetClearance } from '../lambda/question-bank/publication';
import { matchesAnswer } from '../lambda/game/answers';
import { buzzQuickGame, QuickCategory, quickGamePublicState, selectQuickQuestion, startQuickGame, submitQuickAnswer } from '../lambda/game/quick-game';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const clearances: DatasetClearance[] = (['triviaqa', 'searchqa', 'quasar-t'] as const).map(dataset => ({
  dataset, version: 'fixture', rightsEvidence: 'synthetic fixture only', approvedBy: 'test',
}));
const inputs: CurationInput[] = [
  {
    dataset: 'triviaqa', version: 'fixture', recordId: 't1', categoryId: 'history', value: 100, approvedAliases: ['Alternative'],
    record: { QuestionId: 't1', Question: 'Synthetic clue', Answer: { Value: 'Synthetic answer', Aliases: ['Alternative'] } },
  },
  {
    dataset: 'quasar-t', version: 'fixture', recordId: 'q1', categoryId: 'history', value: 100,
    record: { uid: 'q1', question: 'Synthetic clue', answer: 'Synthetic answer' },
  },
  {
    dataset: 'searchqa', version: 'fixture', recordId: 's1', categoryId: 'history', value: 200,
    record: { question: '', answer: 'Synthetic answer', category: 'History', value: '$200', round: 'Jeopardy', air_date: '2000-01-01', show_number: '1' },
  },
];

describe('rights-gated curation', () => {
  test('adds only deterministic machine count variants without changing reviewed questions', () => {
    const source = { ...inputs[1], record: { uid: 'q1', question: 'How many times?', answer: 'none' } };
    const human = curateQuestions([source], clearances, new Set(['history'])).questions[0].question;
    const machine = curateQuestions([source], clearances, new Set(['history']), { machinePrepared: true }).questions[0].question;
    expect(human.aliases).toEqual([]);
    expect(machine.aliases).toEqual(['0', 'zero']);
    expect(machine.id).toBe(human.id);
    expect(machine.revision).not.toBe(human.revision);
    expect(matchesAnswer('0', machine.answer, machine.aliases)).toBe(true);
  });

  test('merges source provenance and quarantines invalid records without including raw content', () => {
    const result = curateQuestions(inputs, clearances, new Set(['history']));
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].question.sources.map(source => source.dataset)).toEqual(['quasar-t', 'triviaqa']);
    expect(result.questions[0].question.aliases).toEqual(['Alternative']);
    expect(result.rejected).toEqual([{ dataset: 'searchqa', version: 'fixture', recordId: 's1', reason: 'question must be a non-empty string' }]);
    expect(JSON.stringify(result.rejected)).not.toContain('Synthetic answer');
  });

  test('requires all source approvals and the exact cleared version before parsing', () => {
    expect(() => curateQuestions(inputs, clearances.slice(0, 2), new Set(['history']))).toThrow('clearance');
    expect(() => curateQuestions([{ ...inputs[0], version: 'other' }], clearances, new Set(['history']))).toThrow('not cleared');
  });

  test('rejects invalid labels and mismatched or duplicate source identities', () => {
    const invalid = { ...inputs[0], categoryId: 'unknown' };
    const mismatch = { ...inputs[1], recordId: 'different' };
    const result = curateQuestions([invalid, mismatch], clearances, new Set(['history']));
    expect(result.questions).toHaveLength(0);
    expect(result.rejected.map(item => item.reason)).toEqual(['Invalid category or difficulty assignment', 'Source record ID mismatch']);
    expect(() => curateQuestions([inputs[0], inputs[0]], clearances, new Set(['history']))).toThrow('Duplicate source record ID');
  });

  test('requires explicit alias review and only accepts approved source aliases', () => {
    const source = { ...inputs[0], record: { QuestionId: 't1', Question: 'Synthetic clue',
      Answer: { Value: 'Synthetic answer', Aliases: ['Good alias', 'Incorrect alias'] } } };
    const unreviewed = curateQuestions([{ ...source, approvedAliases: undefined }], clearances, new Set(['history']));
    expect(unreviewed.rejected[0].reason).toContain('explicit review');
    const reviewed = curateQuestions([{ ...source, approvedAliases: ['Good alias'] }], clearances, new Set(['history']));
    expect(reviewed.questions[0].question.aliases).toEqual(['Good alias']);
    const accepted = reviewed.questions[0].question;
    expect(matchesAnswer('Good alias', accepted.answer, accepted.aliases)).toBe(true);
    expect(matchesAnswer('Incorrect alias', accepted.answer, accepted.aliases)).toBe(false);
    expect(curateQuestions([{ ...source, approvedAliases: [] }], clearances, new Set(['history']))
      .questions[0].question.aliases).toEqual([]);
    expect(curateQuestions([{ ...source, approvedAliases: [] }], clearances, new Set(['history']))
      .questions[0].question.revision).not.toBe(accepted.revision);
    expect(curateQuestions([{ ...source, approvedAliases: ['invented'] }], clearances, new Set(['history']))
      .rejected[0].reason).toContain('distinct source aliases');
    expect(curateQuestions([{ ...source, approvedAliases: ['Good alias', 'Good alias'] }], clearances, new Set(['history']))
      .rejected[0].reason).toContain('distinct source aliases');
  });

  test('accepts documented reviewer-provided answers without approving source aliases', () => {
    const source = { ...inputs[0], approvedAliases: [], reviewedAliases: [
      { answer: '  Another   answer ', evidence: 'Independent fixture reference', reviewedBy: 'reviewer' },
    ] };
    const result = curateQuestions([source], clearances, new Set(['history']));
    const question = result.questions[0].question;
    expect(question.aliases).toEqual(['Another answer']);
    expect(matchesAnswer('another answer', question.answer, question.aliases)).toBe(true);
    expect(matchesAnswer('Alternative', question.answer, question.aliases)).toBe(false);
    expect(question.revision).not.toBe(curateQuestions([{ ...source, reviewedAliases: [] }], clearances, new Set(['history']))
      .questions[0].question.revision);
    expect(curateQuestions([{ ...source, reviewedAliases: [
      { answer: 'Other', evidence: '', reviewedBy: 'reviewer' },
    ] }], clearances, new Set(['history'])).rejected[0].reason).toContain('evidence');
    expect(curateQuestions([{ ...source, reviewedAliases: [
      { answer: 'Other', evidence: 'source', reviewedBy: 'reviewer' },
      { answer: '  OTHER ', evidence: 'source', reviewedBy: 'reviewer' },
    ] }], clearances, new Set(['history'])).rejected[0].reason).toContain('distinct');
  });

  test('uses documented corrected canonical answer without accepting the old answer', () => {
    const source = { ...inputs[1], correction: {
      answer: 'Corrected answer', evidence: 'Fixture evidence', reviewedBy: 'reviewer',
    } };
    const corrected = curateQuestions([source], clearances, new Set(['history'])).questions[0].question;
    const original = curateQuestions([inputs[1]], clearances, new Set(['history'])).questions[0].question;
    expect(corrected.sources).toEqual(original.sources);
    expect(corrected.id).not.toBe(original.id);
    expect(corrected.revision).not.toBe(original.revision);
    expect(matchesAnswer('Corrected answer', corrected.answer, corrected.aliases)).toBe(true);
    expect(matchesAnswer('Synthetic answer', corrected.answer, corrected.aliases)).toBe(false);
    const malformed = curateQuestions([{ ...source, correction: {
      answer: 'Corrected answer', evidence: '', reviewedBy: 'reviewer',
    } }], clearances, new Set(['history']));
    expect(malformed.questions).toHaveLength(0);
    expect(malformed.rejected[0].reason).toContain('evidence');
  });

  test('deduplicates corrected questions by corrected content and merges reviewed provenance', () => {
    const result = curateQuestions([
      { ...inputs[1], correction: { answer: 'Correct answer', evidence: 'Reference', reviewedBy: 'reviewer' } },
      { ...inputs[0], record: { QuestionId: 't1', Question: 'Synthetic clue',
        Answer: { Value: 'Correct answer', Aliases: ['Alternative'] } } },
    ], clearances, new Set(['history']));
    expect(result.rejected).toEqual([]);
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].question.sources.map(source => source.dataset)).toEqual(['quasar-t', 'triviaqa']);
    expect(result.questions[0].question.aliases).toEqual(['Alternative']);
  });

  test('judges a corrected answer in gameplay without exposing it before resolution', () => {
    const result = curateQuestions([{
      ...inputs[1], correction: { answer: 'Correct answer', evidence: 'Reference', reviewedBy: 'reviewer' },
    }], clearances, new Set(['history']));
    const question = result.questions[0].question;
    const board: QuickCategory[] = Array.from({ length: 5 }, (_, index) => ({
      name: `Category ${index}`, slug: `c${index}`,
      questions: QUESTION_VALUES.map(value => index === 0 && value === 100
        ? { id: question.id, value, clue: question.clue, answer: question.answer, aliases: question.aliases }
        : { id: `${index}-${value}`, value, clue: `Clue ${index}-${value}`, answer: `Answer ${index}-${value}`, aliases: [] }),
    }));
    let game = startQuickGame(board, [{ id: 'one', name: 'One', score: 0, connected: true }], () => 0);
    game = buzzQuickGame(selectQuickQuestion(game, 'one', 'c0', 100), 'one');
    expect(JSON.stringify(quickGamePublicState(game))).not.toContain('Correct answer');
    expect(submitQuickAnswer(game, 'one', 'Synthetic answer', { random: () => 0 }).correct).toBe(false);
    const response = submitQuickAnswer(game, 'one', 'Correct answer', { random: () => 0 });
    expect(response.correct).toBe(true);
    expect(response.game.revealedAnswer).toBe('Correct answer');
  });

  test('uses reviewer-provided answers in gameplay without exposing them before resolution', () => {
    const result = curateQuestions([{
      ...inputs[1], reviewedAliases: [{ answer: 'Accepted alternative', evidence: 'Fixture evidence', reviewedBy: 'reviewer' }],
    }], clearances, new Set(['history']));
    const question = result.questions[0].question;
    const board: QuickCategory[] = Array.from({ length: 5 }, (_, index) => ({
      name: `Category ${index}`, slug: `c${index}`,
      questions: QUESTION_VALUES.map(value => index === 0 && value === 100
        ? { id: question.id, value, clue: question.clue, answer: question.answer, aliases: question.aliases }
        : { id: `${index}-${value}`, value, clue: `Clue ${index}-${value}`, answer: `Answer ${index}-${value}`, aliases: [] }),
    }));
    let game = startQuickGame(board, [{ id: 'one', name: 'One', score: 0, connected: true }], () => 0);
    game = selectQuickQuestion(game, 'one', 'c0', 100);
    expect(JSON.stringify(quickGamePublicState(game))).not.toContain('Accepted alternative');
    game = buzzQuickGame(game, 'one');
    const response = submitQuickAnswer(game, 'one', 'accepted alternative', { random: () => 0 });
    expect(response.correct).toBe(true);
    expect(response.game.players[0].score).toBe(100);
    expect(response.game.revealedAnswer).toBe('Synthetic answer');
  });

  test('retains SearchQA metadata in the curated provenance without retaining snippets', () => {
    const valid: CurationInput = {
      ...inputs[2], record: {
        question: 'Synthetic clue', answer: 'Synthetic answer', category: 'History',
        value: '$200', round: 'Jeopardy', air_date: '2000-01-01', show_number: '1',
        search_results: [{ snippet: 'Unverified evidence' }],
      },
    };
    const result = curateQuestions([inputs[0], valid], clearances, new Set(['history']));
    expect(result.questions[0].question.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        dataset: 'searchqa',
        original: { category: 'History', value: '$200', round: 'Jeopardy', airDate: '2000-01-01', showNumber: '1' },
      }),
    ]));
    expect(JSON.stringify(result)).not.toContain('Unverified evidence');
  });
});
