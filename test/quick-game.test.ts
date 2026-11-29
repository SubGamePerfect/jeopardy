import {
  buzzQuickGame, expireQuickQuestion, QuickCategory, QuickPlayer, quickGamePublicState,
  selectQuickQuestion, setQuickPlayerConnected, startQuickGame, submitQuickAnswer,
} from '../lambda/game/quick-game';
import { QUESTION_VALUES } from '../lambda/question-bank/selection';

const random = () => 0;
const board: QuickCategory[] = Array.from({ length: 5 }, (_, i) => ({
  name: `Category ${i}`, slug: `category-${i}`,
  questions: QUESTION_VALUES.map(value => ({
    id: `${i}-${value}`, value, clue: `Clue ${i} ${value}`, answer: `Secret ${i} ${value}`, aliases: [`Alias ${i} ${value}`],
  })),
}));
const players: QuickPlayer[] = [
  { id: 'one', name: 'One', score: 0, connected: true },
  { id: 'two', name: 'Two', score: 0, connected: true },
];

describe('hostless quick game rules', () => {
  test('requires a complete unique board and connected player', () => {
    expect(() => startQuickGame(board.slice(1), players, random)).toThrow('five');
    expect(() => startQuickGame(board, [], random)).toThrow('connected player');
    expect(() => startQuickGame(board, players, () => 2)).toThrow('random');
  });

  test('wrong answer allows another player, hides answers until correct and awards chooser', () => {
    let game = startQuickGame(board, players, random);
    expect(JSON.stringify(quickGamePublicState(game))).not.toContain('Secret');
    expect(() => selectQuickQuestion(game, 'two', 'category-0', 100)).toThrow('cannot select');
    game = selectQuickQuestion(game, 'one', 'category-0', 100);
    expect(quickGamePublicState(game).active?.clue).toBe('Clue 0 100');
    expect(JSON.stringify(quickGamePublicState(game))).not.toContain('Secret');
    game = buzzQuickGame(game, 'one');
    const wrong = submitQuickAnswer(game, 'one', 'wrong', { random });
    expect(wrong.correct).toBe(false);
    expect(wrong.game.players[0].score).toBe(-100);
    expect(JSON.stringify(quickGamePublicState(wrong.game))).not.toContain('Secret');
    expect(() => buzzQuickGame(wrong.game, 'one')).toThrow('cannot buzz');
    game = buzzQuickGame(wrong.game, 'two');
    const correct = submitQuickAnswer(game, 'two', ' ALIAS 0 100 ', { random });
    expect(correct.correct).toBe(true);
    expect(correct.game.players[1].score).toBe(100);
    expect(correct.game.chooserId).toBe('two');
    expect(quickGamePublicState(correct.game).revealedAnswer).toBe('Secret 0 100');
    expect(() => selectQuickQuestion(correct.game, 'two', 'category-0', 100)).toThrow('unavailable');
  });

  test('timeouts resolve unanswered questions or let remaining players buzz', () => {
    const initial = selectQuickQuestion(startQuickGame(board, players, random), 'one', 'category-0', 200);
    const timeout = expireQuickQuestion(initial, random);
    expect(timeout.phase).toBe('choosing');
    expect(timeout.chooserId).toBe('one');
    expect(timeout.revealedAnswer).toBe('Secret 0 200');
    const answering = buzzQuickGame(initial, 'one');
    const steal = expireQuickQuestion(answering, random);
    expect(steal.phase).toBe('buzzing');
    expect(quickGamePublicState(steal).failedPlayerIds).toEqual(['one']);
    expect(JSON.stringify(quickGamePublicState(steal))).not.toContain('Secret');
    expect(JSON.stringify(quickGamePublicState(steal))).not.toContain('Alias');
    expect(steal.players[0].score).toBe(-200);
    expect(steal.revealedAnswer).toBeNull();
  });

  test('completes precisely after 25 questions', () => {
    let game = startQuickGame(board, players, random);
    for (const category of board) {
      for (const question of category.questions) {
        game = selectQuickQuestion(game, 'one', category.slug, question.value);
        game = buzzQuickGame(game, 'one');
        game = submitQuickAnswer(game, 'one', question.answer, { random }).game;
      }
    }
    expect(game.phase).toBe('ended');
    expect(game.usedQuestionIds).toHaveLength(25);
    expect(game.chooserId).toBeNull();
  });

  test('recovers when the chooser or buzzing player disconnects', () => {
    let game = startQuickGame(board, players, random);
    game = setQuickPlayerConnected(game, 'one', false, random);
    expect(game.chooserId).toBe('two');
    game = selectQuickQuestion(game, 'two', 'category-0', 100);
    game = setQuickPlayerConnected(game, 'one', true, random);
    game = buzzQuickGame(game, 'two');
    game = setQuickPlayerConnected(game, 'two', false, random);
    expect(game.phase).toBe('buzzing');
    expect(game.players[1].score).toBe(0);
    game = buzzQuickGame(game, 'one');
    game = submitQuickAnswer(game, 'one', 'Secret 0 100', { random }).game;
    game = setQuickPlayerConnected(game, 'one', false, random);
    expect(game.chooserId).toBeNull();
    game = setQuickPlayerConnected(game, 'two', true, random);
    expect(game.chooserId).toBe('two');
  });
});
