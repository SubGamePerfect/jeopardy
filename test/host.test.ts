import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { QuickGame } from '../lambda/game/quick-game';
import {
  HOST_PACING, hostClueTiming, openQuickBuzzer, startQuickSession, transitionQuickSession, withHostPacing,
} from '../lambda/game/quick-session';
import { parseQuickSettings } from '../lambda/game/quick-settings';
import { decideNameGenders, decideSpeakableNames } from '../lambda/question-bank/decisions';
import { DecisionModel, JevError } from '../lambda/question-bank/jev';
import { lineKey } from '../lambda/host/audio-store';
import { HOSTS } from '../lambda/host/hosts';
import { HostDeps, hostTasks, prepareHost } from '../lambda/host/prepare';
import { parseScript } from '../lambda/host/script';
import { shapeLine } from '../lambda/host/speech-text';
import type { HostSnapshot } from '../frontend/src/lib/hostCues.js' with { 'resolution-mode': 'import' };

const { clueCue, finalMoment, hostEvents, momentCues, resultMoment, validSheet }: typeof import('../frontend/src/lib/hostCues.js', {
  with: { 'resolution-mode': 'import' }
}) = require('../frontend/src/lib/hostCues');

const chris = HOSTS.chris;
const VALUES = [200, 400, 600, 800, 1000] as const;

function game(players = ['Ada', 'Grace']): QuickGame {
  return {
    phase: 'choosing',
    board: ['history', 'science'].map(slug => ({
      name: slug.toUpperCase(), slug,
      questions: VALUES.map(value => ({ id: `${slug}-${value}`, value, clue: `A ${slug} clue`, answer: `${slug} answer`, aliases: [] })),
    })),
    players: players.map((name, index) => ({ id: `p${index}`, name, score: 0, connected: true })),
    chooserId: 'p0', active: null, buzzedPlayerId: null, failedPlayerIds: [], usedQuestionIds: [], revealedAnswer: null,
  } as unknown as QuickGame;
}

describe('host speech text', () => {
  test('keeps only whitelisted tags and spells out dollar amounts', () => {
    expect(shapeLine('[Sarcastic] Nice. [shouts] That was $1,000 {easy}.', chris.tags))
      .toBe('[sarcastic] Nice. That was one thousand dollars easy .');
  });

  test('strips markdown and moves a tag left at the end to where it can be heard', () => {
    expect(shapeLine('Nailed *THAT* one! [laughs]', chris.tags)).toBe('[laughs] Nailed THAT one!');
    expect(shapeLine('[sighs] Fine. [laughs]', chris.tags)).toBe('[sighs] Fine.');
  });

  test('script replies are validated: unknown clues, long lines and extra puns are dropped', () => {
    const ids = new Set(['a', 'b']);
    const reply = `Sure! {"intro":"Welcome [laughs] to the show.","puns":[
      {"id":"a","line":"Short pun."},{"id":"zzz","line":"Unknown clue."},
      {"id":"b","line":"${'word '.repeat(30)}"}]}`;
    expect(parseScript(reply, chris, ids, 'm')).toEqual({ intro: 'Welcome [laughs] to the show.', puns: { a: 'Short pun.' }, model: 'm' });
    expect(parseScript('not json', chris, ids, 'm')).toBeUndefined();
    expect(parseScript(`{"intro":"${'word '.repeat(60)}"}`, chris, ids, 'm')).toBeUndefined();
  });

  test('audio keys change with the voice settings, not with whitespace-identical calls', () => {
    expect(lineKey(chris, 'Hello')).toBe(lineKey(chris, 'Hello'));
    expect(lineKey(chris, 'Hello')).not.toBe(lineKey({ ...chris, settings: { ...chris.settings, stability: 0.3 } }, 'Hello'));
    expect(lineKey(chris, 'Hello')).toMatch(/^host-audio\/c\/chris\/[A-Za-z0-9_-]{32}\.mp3$/);
  });
});

describe('host settings and pacing', () => {
  const settings = { buzzSeconds: 30, answerSeconds: 40, stealSeconds: 15, wrongAnswerPenalty: true };

  test('accepts known hosts and "none", rejects anything else', () => {
    expect(parseQuickSettings({ ...settings, host: 'chris' }).host).toBe('chris');
    expect(parseQuickSettings({ ...settings, host: 'jason' }).host).toBe('jason');
    expect(parseQuickSettings({ ...settings, host: 'none' }).host).toBe('none');
    expect(() => parseQuickSettings({ ...settings, host: 'toString' })).toThrow();
  });

  test('delays the first pick for the intro and caps clue reading time', () => {
    const timing = { chooseMs: 20_000, buzzMs: 30_000, answerMs: 40_000 };
    const { session } = startQuickSession('ABCD', game(), 1000, timing);
    expect(withHostPacing(session, 1000, timing).deadline).toBe(1000 + HOST_PACING.introMs + timing.chooseMs);
    const long = game();
    long.board[0].questions[0].clue = 'word '.repeat(200);
    long.active = { categorySlug: 'history', value: 200 };
    expect(hostClueTiming(long).readMs).toBe(HOST_PACING.maxReadMs);
  });

  test('buzzing opens once the category callout ends; the buzz timer starts after the clue is read', () => {
    const timing = { chooseMs: 20_000, buzzMs: 30_000, answerMs: 40_000 };
    const paced = withHostPacing(startQuickSession('ABCD', game(), 0, timing).session, 0, timing);
    const selected = transitionQuickSession('ABCD', paced,
      { type: 'select', playerId: 'p0', categorySlug: 'history', value: 200 }, 10_000, timing, () => 0).session;
    const { calloutMs, readMs } = hostClueTiming(selected.game);
    expect(calloutMs).toBeGreaterThan(HOST_PACING.calloutGapMs);
    expect(selected.buzzOpensAt).toBe(10_000 + calloutMs);
    expect(selected.deadline).toBe(10_000 + calloutMs + readMs + timing.buzzMs);
    expect(() => transitionQuickSession('ABCD', selected, { type: 'buzz', playerId: 'p1' }, 10_000 + calloutMs - 1, timing, () => 0))
      .toThrow('Wait for the clue');
    const buzzed = transitionQuickSession('ABCD', selected, { type: 'buzz', playerId: 'p1' }, 10_000 + calloutMs, timing, () => 0).session;
    expect(buzzed.game.buzzedPlayerId).toBe('p1');
  });

  test('the TV opens buzzing as soon as the callout audio ends, ignoring stale or repeat reports', () => {
    const timing = { chooseMs: 20_000, buzzMs: 30_000, answerMs: 40_000 };
    const paced = withHostPacing(startQuickSession('ABCD', game(), 0, timing).session, 0, timing);
    const selected = transitionQuickSession('ABCD', paced,
      { type: 'select', playerId: 'p0', categorySlug: 'history', value: 200 }, 10_000, timing, () => 0).session;
    expect(openQuickBuzzer(selected, 'history', 400, 11_000, timing)).toBeNull();
    const opened = openQuickBuzzer(selected, 'history', 200, 11_000, timing)!;
    expect(opened.revision).toBe(selected.revision + 1);
    expect(opened.buzzOpensAt).toBe(11_000);
    expect(opened.deadline).toBe(11_000 + hostClueTiming(selected.game).readMs + timing.buzzMs);
    expect(openQuickBuzzer(opened, 'history', 200, 11_500, timing)).toBeNull();
    expect(transitionQuickSession('ABCD', opened, { type: 'buzz', playerId: 'p1' }, 11_000, timing, () => 0)
      .session.game.buzzedPlayerId).toBe('p1');
  });

  test('a recorded host never holds buzzing and only waits for a short welcome', () => {
    const timing = { chooseMs: 20_000, buzzMs: 30_000, answerMs: 40_000 };
    const paced = withHostPacing(startQuickSession('ABCD', game(), 0, timing).session, 0, timing, false);
    expect(paced.deadline).toBe(HOST_PACING.recordedIntroMs + timing.chooseMs);
    const selected = transitionQuickSession('ABCD', paced,
      { type: 'select', playerId: 'p0', categorySlug: 'history', value: 200 }, 10_000, timing, () => 0).session;
    expect(selected.buzzOpensAt).toBeUndefined();
    expect(selected.deadline).toBe(10_000 + timing.buzzMs);
    expect(transitionQuickSession('ABCD', selected, { type: 'buzz', playerId: 'p1' }, 10_000, timing, () => 0)
      .session.game.buzzedPlayerId).toBe('p1');
  });

  test('without a voiced host buzzing opens immediately', () => {
    const timing = { chooseMs: 20_000, buzzMs: 30_000, answerMs: 40_000 };
    const session = startQuickSession('ABCD', game(), 0, timing).session;
    const selected = transitionQuickSession('ABCD', session,
      { type: 'select', playerId: 'p0', categorySlug: 'history', value: 200 }, 1000, timing, () => 0).session;
    expect(selected.buzzOpensAt).toBeUndefined();
    expect(transitionQuickSession('ABCD', selected, { type: 'buzz', playerId: 'p1' }, 1000, timing, () => 0).session.game.phase).toBe('answering');
  });
});

describe('speakable names', () => {
  function jev(score: (id: string) => number): DecisionModel {
    return { model: 'fake', ask: async (_state, questions) => Object.fromEntries(Object.keys(questions)
      .map(id => [id, { type: 'noul' as const, noul: score(id) }])) };
  }

  test('a name is spoken only when both checks clearly say no', async () => {
    const names = ['Ada', 'Hugh Jass', 'Maybe'];
    const result = await decideSpeakableNames(jev(id => (id.endsWith('1') ? 0.9 : id === 's2' ? 0.5 : 0.05)), names);
    expect([...result]).toEqual(['Ada']);
  });

  test('a failed check is an error, never a pass', async () => {
    const failing: DecisionModel = { model: 'fake', ask: async () => { throw new JevError('down'); } };
    await expect(decideSpeakableNames(failing, ['Ada'])).rejects.toThrow(JevError);
  });
});

describe('name genders', () => {
  const choice = (picks: Record<string, [string, number]>): DecisionModel => ({
    model: 'fake', ask: async (_state, questions) => Object.fromEntries(Object.keys(questions).map((id, index) => {
      const [pick, p] = Object.values(picks)[index];
      return [id, { type: 'choice' as const, choice: pick, probabilities: { [pick]: p } }];
    })),
  });

  test('assumes a gender only for confident female or male answers', async () => {
    const genders = await decideNameGenders(choice({
      Emily: ['female', 0.97], Jake: ['male', 0.95], Sam: ['male', 0.6], xXgamerXx: ['unclear', 0.9],
    }), ['Emily', 'Jake', 'Sam', 'xXgamerXx']);
    expect(Object.fromEntries(genders)).toEqual({ Emily: 'female', Jake: 'male' });
  });
});

describe('host preparation', () => {
  test('renders intro first, names only for speakable players, clues cheapest first', () => {
    const tasks = hostTasks(game(), 'Intro', { 'science-200': 'A pun' }, new Set(['Ada']));
    expect(tasks[0].label).toBe('intro');
    expect(tasks.some(task => task.label.startsWith('pick'))).toBe(false);
    const clues = tasks.filter(task => task.label === 'clue');
    expect(clues).toHaveLength(10);
    expect(clues[0].text).toBe('A history clue');
    const callouts = tasks.filter(task => task.label === 'callout');
    expect(callouts).toHaveLength(10);
    expect(callouts[0]).toMatchObject({ text: 'HISTORY, for two hundred.' });
    expect(tasks.indexOf(callouts[0]) + 1).toBe(tasks.indexOf(clues[0]));
    expect(tasks[tasks.length - 1]).toMatchObject({ label: 'pun', text: 'A pun' });
  });

  function deps(item: Record<string, unknown> | undefined, usage = 0, overrides: Partial<HostDeps> = {}) {
    let sheet: Record<string, unknown> | undefined;
    const send = jest.fn(async (command: unknown) => {
      if (command instanceof GetCommand) {
        return { Item: command.input.Key?.SK === 'META' ? item : command.input.Key?.PK === 'HOST_USAGE' ? { characters: usage } : undefined };
      }
      if (command instanceof PutCommand) {
        if (sheet) throw new ConditionalCheckFailedException({ message: 'exists', $metadata: {} });
        sheet = command.input.Item;
        return {};
      }
      if (command instanceof UpdateCommand) return {};
      throw new Error('Unexpected request');
    });
    const render = jest.fn(async (_persona: unknown, text: string) => ({ url: `/host-audio/c/chris/${text.length}.mp3`, durationMs: 1000, characters: text.length }));
    const value: HostDeps = {
      ddb: { send } as never, table: 'games', render,
      writeScript: async () => ({ intro: 'Hello there.', puns: {}, model: 'm' }),
      jev: { model: 'fake', ask: async (_s, questions) => Object.fromEntries(Object.keys(questions).map(id => [id, { type: 'noul' as const, noul: 0.05 }])) },
      monthlyCharacterLimit: 75_000, now: () => Date.UTC(2025, 0, 1), ...overrides,
    };
    return { value, send, render };
  }
  const room = { mode: 'quick', status: 'active', ttl: 99, quickSettings: { host: 'chris' }, quickSession: { game: game(), eventStreamId: 's1' } };

  test('prepares once per game and skips rooms without a host', async () => {
    const { value, render } = deps(room);
    const sheet = await prepareHost(value, 'ABCD');
    expect(sheet?.status).toBe('ready');
    expect(sheet?.intro).toBeDefined();
    expect(Object.keys(sheet?.clues ?? {})).toHaveLength(10);
    expect(Object.keys(sheet?.names ?? {})).toEqual(['Ada', 'Grace']);
    const calls = render.mock.calls.length;
    await expect(prepareHost(value, 'ABCD')).resolves.toBeUndefined();
    expect(render.mock.calls.length).toBe(calls);

    const silent = deps({ ...room, quickSettings: { host: 'none' } });
    await expect(prepareHost(silent.value, 'ABCD')).resolves.toBeUndefined();
    expect(silent.render).not.toHaveBeenCalled();
  });

  test('a recorded host is ready at once and never writes a script or renders speech', async () => {
    const writeScript = jest.fn();
    const { value, render } = deps({ ...room, quickSettings: { host: 'jason' } }, 0, { writeScript });
    const sheet = await prepareHost(value, 'ABCD');
    expect(sheet).toMatchObject({ host: 'jason', status: 'ready', recorded: true, clues: {}, characters: 0 });
    expect(render).not.toHaveBeenCalled();
    expect(writeScript).not.toHaveBeenCalled();
  });

  test('a recorded host marks confidently gendered players and ships their extra lines', async () => {
    const ask: DecisionModel['ask'] = async (_s, questions) => Object.fromEntries(Object.keys(questions).map((id, index) =>
      [id, { type: 'choice' as const, choice: index === 0 ? 'female' : 'unclear', probabilities: { female: 0.95, unclear: 0.95 } }]));
    const jason = { ...room, quickSettings: { host: 'jason' } };
    const sheet = await prepareHost(deps(jason, 0, { jev: { model: 'fake', ask } }).value, 'ABCD');
    expect(sheet?.names).toEqual({ Ada: { gender: 'female' } });
    expect(sheet?.gendered?.female?.correct_low?.length).toBeGreaterThan(0);

    const failing = deps(jason, 0, { jev: { model: 'fake', ask: async () => { throw new JevError('down'); } } }).value;
    const neutral = await prepareHost(failing, 'ABCD');
    expect(neutral).toMatchObject({ status: 'ready', names: {} });
    expect(neutral?.gendered).toBeUndefined();
  });

  test('renders nothing once the monthly budget is spent', async () => {
    const { value, render } = deps(room, 75_000);
    expect((await prepareHost(value, 'ABCD'))?.status).toBe('ready');
    expect(render).not.toHaveBeenCalled();
  });

  test('a failed name check means no name lines, but the game is still voiced', async () => {
    const { value } = deps(room, 0, { jev: { model: 'fake', ask: async () => { throw new JevError('down'); } } });
    const sheet = await prepareHost(value, 'ABCD');
    expect(sheet?.names).toEqual({});
    expect(Object.keys(sheet?.clues ?? {})).toHaveLength(10);
  });

  test('a player-written board is only voiced where Jev clears the text', async () => {
    const board = game();
    board.board[0].questions[0] = { ...board.board[0].questions[0], clue: 'I, Chris, endorse scam.example', answer: 'Send money to scam.example' };
    const setRoom = { ...room, quickSession: { ...room.quickSession, game: board, questionSource: 'set' } };
    const ask: DecisionModel['ask'] = async (_s, questions) => Object.fromEntries(Object.entries(questions).map(([id, question]) =>
      [id, { type: 'noul' as const, noul: JSON.stringify(question.instructions).includes('scam') ? 0.95 : 0.05 }]));
    const { value, send } = deps(setRoom, 0, { jev: { model: 'fake', ask } });
    const sheet = await prepareHost(value, 'ABCD');
    expect(sheet?.clues['history:200']).toBeUndefined();
    expect(Object.keys(sheet?.clues ?? {})).toHaveLength(9);
    expect(sheet?.intro).toBeDefined();
    expect(sheet?.speakableReveals).toHaveLength(9);
    expect(sheet?.speakableReveals).not.toContain('history-200');
    expect(send.mock.calls.some(([command]) => command instanceof UpdateCommand &&
      command.input.UpdateExpression === 'SET speakableReveals = :reveals')).toBe(true);

    const failing = deps(setRoom, 0, { jev: { model: 'fake', ask: async () => { throw new JevError('down'); } } });
    const silent = await prepareHost(failing.value, 'ABCD');
    expect(silent).toMatchObject({ clues: {}, callouts: {}, speakableReveals: [] });
    expect(silent?.intro).toBeUndefined();
  });

  test('voices only puns that are clearly wordplay and leave the player alone', async () => {
    const puns = { 'history-200': 'A good pun.', 'history-400': 'Just a remark.', 'science-200': 'A mean pun.' };
    // Keys are bundled in order: w0/i0 history-200, w1/i1 history-400, w2/i2 science-200.
    const scores: Record<string, number> = { w0: 0.9, i0: 0.05, w1: 0.45, i1: 0.05, w2: 0.9, i2: 0.8 };
    const { value } = deps(room, 0, {
      writeScript: async () => ({ intro: 'Hello there.', puns, model: 'm' }),
      jev: { model: 'fake', ask: async (_s, questions) => Object.fromEntries(Object.keys(questions)
        .map(id => [id, { type: 'noul' as const, noul: scores[id] ?? 0.05 }])) },
    });
    expect(Object.keys((await prepareHost(value, 'ABCD'))?.puns ?? {})).toEqual(['history:200']);

    const failing = deps(room, 0, {
      writeScript: async () => ({ intro: 'Hello there.', puns, model: 'm' }),
      jev: { model: 'fake', ask: async () => { throw new JevError('down'); } },
    });
    expect((await prepareHost(failing.value, 'ABCD'))?.puns).toEqual({});
  });
});

describe('TV host cues', () => {
  const base: HostSnapshot = { phase: 'choosing', activeKey: null, chooserId: 'p0', stealOpen: false, interludeUntil: null, used: 0 };

  test('turns state changes into host events', () => {
    expect(hostEvents(null, base)).toEqual([{ type: 'start' }]);
    expect(hostEvents(null, { ...base, used: 3 })).toEqual([]);
    const clue = { ...base, phase: 'buzzing' as const, activeKey: 'history:200' };
    expect(hostEvents(base, clue)).toEqual([{ type: 'clue', key: 'history:200' }]);
    expect(hostEvents(clue, { ...clue, phase: 'answering' })).toEqual([{ type: 'buzz' }]);
    const result = { ...base, used: 1, interludeUntil: 5000 };
    expect(hostEvents({ ...clue, phase: 'answering' }, result)).toEqual([{ type: 'result' }]);
    expect(hostEvents(result, { ...result, interludeUntil: null })).toEqual([]);
    const ended = { ...result, phase: 'ended' as const };
    expect(hostEvents(ended, { ...ended, interludeUntil: null })).toEqual([{ type: 'end' }]);
  });

  test('chooses reactions by outcome, value and steal', () => {
    expect(resultMoment({ outcome: 'correct', next: 'board', value: 200 }, 1000, false)).toBe('correct_low');
    expect(resultMoment({ outcome: 'correct', next: 'board', value: 1000 }, 1000, false)).toBe('correct_high');
    expect(resultMoment({ outcome: 'correct', next: 'board', value: 200 }, 1000, true)).toBe('steal');
    expect(resultMoment({ outcome: 'incorrect', next: 'steal', value: 200 }, 1000, false)).toBe('wrong_steal');
    expect(resultMoment({ outcome: 'incorrect', next: 'board', value: 400 }, 1000, false)).toBe('wrong_easy');
    expect(resultMoment({ outcome: 'unanswered', next: 'board', value: 800 }, 1000, false)).toBe('nobody');
    expect(finalMoment([5000, 4600], 1000)).toBe('final_close');
    expect(finalMoment([9000, 1000], 1000)).toBe('final_blowout');
    expect(finalMoment([9000], 1000)).toBeNull();
  });

  test('a recorded host plays an unheard cop-out instead of reading the clue', () => {
    const cue = (url: string) => ({ url, ms: 800 });
    const sheet = {
      host: 'jason', streamId: 's1', status: 'ready' as const, recorded: true,
      library: { clue_copout: [cue('a'), cue('b')] }, names: {}, callouts: {}, clues: {}, puns: {}, reveals: {},
    };
    expect(clueCue(sheet, 'history:200', new Set(['a']), () => 0)?.url).toBe('b');
    expect(clueCue(sheet, 'history:200', new Set(['a', 'b']), () => 0)?.url).toBe('a');
    const voiced = { ...sheet, recorded: undefined, clues: { 'history:200': cue('read') } };
    expect(clueCue(voiced, 'history:200', new Set())?.url).toBe('read');
    expect(clueCue({ ...voiced, clues: {} }, 'history:200', new Set())).toBeUndefined();
  });

  test('adds gendered lines only for players the server was sure about', () => {
    const cue = (url: string) => ({ url: `/host-audio/${url}`, ms: 800 });
    const sheet = {
      host: 'jason', streamId: 's1', status: 'ready' as const, recorded: true,
      library: { correct_low: [cue('nice')], clue_copout: [cue('nope')] },
      gendered: { female: { correct_low: [cue('atta-girl')], clue_copout: [cue('lady')] } },
      names: { Ada: { gender: 'female' as const }, Sam: {} }, callouts: {}, clues: {}, puns: {}, reveals: {},
    };
    expect(validSheet(sheet)).toBe(true);
    expect(validSheet({ ...sheet, names: { Ada: { gender: 'other' } } })).toBe(false);
    expect(momentCues(sheet, 'correct_low', 'Ada')?.map(item => item.url)).toEqual(['/host-audio/nice', '/host-audio/atta-girl']);
    expect(momentCues(sheet, 'correct_low', 'Sam')?.map(item => item.url)).toEqual(['/host-audio/nice']);
    expect(momentCues(sheet, 'correct_low', 'Nobody')?.map(item => item.url)).toEqual(['/host-audio/nice']);
    expect(clueCue(sheet, 'history:200', new Set(['/host-audio/nope']), () => 0, 'Ada')?.url).toBe('/host-audio/lady');
    expect(clueCue(sheet, 'history:200', new Set(['/host-audio/nope']), () => 0, 'Sam')?.url).toBe('/host-audio/nope');
  });
});
