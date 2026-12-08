import { jevAnswerModel } from '../lambda/game/answer-judge';
import { checkFit, ModelClient } from '../lambda/question-bank/bedrock';
import { modelAudit } from '../lambda/question-bank/board-audit';
import { decideAnswer } from '../lambda/question-bank/decisions';
import { DecisionModel, JevClient, JevError, JevQuestion } from '../lambda/question-bank/jev';

/** Answers every question with a Noul chosen by its id; ids missing from the reply mimic a malformed response. */
function fakeJev(score: (id: string) => number | undefined): DecisionModel & { calls: Record<string, JevQuestion>[] } {
  const calls: Record<string, JevQuestion>[] = [];
  return {
    model: 'fake', calls,
    async ask(_state, questions) {
      calls.push(questions);
      return Object.fromEntries(Object.keys(questions).flatMap(id => {
        const noul = score(id);
        return noul === undefined ? [] : [[id, { type: 'noul' as const, noul }]];
      }));
    },
  };
}

const failingJev: DecisionModel = { model: 'fake', ask: async () => { throw new JevError('down'); } };

function textModel(reply: string, decisions?: DecisionModel): ModelClient & { prompts: number } {
  const model = {
    prompts: 0, decisions,
    async converse() { model.prompts += 1; return reply; },
    async embed() { return []; },
  };
  return model;
}

const mlk = { clue: 'He gave the "I Have a Dream" speech.', answer: 'Martin Luther King Jr.', aliases: [] };

describe('Jev answer judge', () => {
  it.each([
    [0.9, 0.1, true],
    [0.1, 0.1, false],
    [0.9, 0.9, false],
    [0.5, 0.1, undefined],
    [0.9, 0.5, undefined],
  ])('same=%s vague=%s gives %s', async (same, vague, verdict) => {
    const jev = fakeJev(id => (id === 'same' ? same : vague));
    await expect(decideAnswer(jev, mlk, 'MLK')).resolves.toBe(verdict);
  });

  it('treats a missing answer as an error rather than a rejection', async () => {
    await expect(decideAnswer(fakeJev(id => (id === 'same' ? 0.9 : undefined)), mlk, 'MLK')).rejects.toThrow(JevError);
  });

  it('uses the text model only when Jev fails', async () => {
    const fallback = jest.fn(async () => true);
    await expect(jevAnswerModel(fakeJev(id => (id === 'same' ? 0.1 : 0.1)), fallback)(mlk, 'Malcolm X')).resolves.toBe(false);
    expect(fallback).not.toHaveBeenCalled();
    await expect(jevAnswerModel(failingJev, fallback)(mlk, 'MLK')).resolves.toBe(true);
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

describe('Jev fit check', () => {
  const category = { name: 'Katseye', description: 'The girl group Katseye' };
  const items = [
    { id: 'band', clue: 'This group formed on the show Dream Academy.', answer: 'Katseye' },
    { id: 'cats', clue: 'A group of these animals is called a clowder.', answer: 'Cats' },
  ];

  it('keeps items Jev judges on topic without asking the text model', async () => {
    const model = textModel('[]', fakeJev(id => (id.startsWith('q1') && id.endsWith('topic') ? 0.05 : 0.9)));
    await expect(checkFit(model, category, items)).resolves.toEqual(new Set(['band']));
    expect(model.prompts).toBe(0);
  });

  it('drops only answers Jev judges older than a modern category, not those with an unsettled era', async () => {
    const modern = { name: 'TikTok Trends', description: 'Viral TikTok trends', profile: {
      kind: 'topic' as const, description: 'Viral TikTok trends', topics: [], answerTypes: [], modern: true,
    } };
    const model = textModel('[]', fakeJev(id => id.endsWith('dated') ? (id.startsWith('q1') ? 0.9 : 0.5) : 0.9));
    await expect(checkFit(model, modern, items)).resolves.toEqual(new Set(['band']));
  });

  it('falls back to the text model when Jev fails', async () => {
    const model = textModel('{"fits":["q1"]}', failingJev);
    await checkFit(model, category, items).catch(() => undefined);
    expect(model.prompts).toBeGreaterThan(0);
  });
});

describe('Jev board audit', () => {
  const item = (key: string, answer: string, locked = false) =>
    ({ key, group: 'Harry Potter', value: 200, clue: `A clue about ${answer}.`, answer, locked });

  it('replaces the unlocked item when a locked clue gives it away', async () => {
    const items = [item('kept', 'Severus Snape', true), item('new', 'Albus Dumbledore')];
    const jev = fakeJev(id => (id === 'h0_1' ? 0.95 : id.startsWith('h') ? 0.05 : id.endsWith('opinion') ? 0.05 : 0.9));
    await expect(modelAudit(textModel('[]', jev), items)).resolves.toEqual([
      { key: 'new', reason: 'gives-away', other: 'kept' },
    ]);
  });

  it('does not ask about pairs of player-written clues', async () => {
    const jev = fakeJev(id => (id.endsWith('opinion') || id.startsWith('h') ? 0.05 : 0.9));
    await modelAudit(textModel('[]', jev), [item('a', 'Hermione', true), item('b', 'Ron', true), item('c', 'Harry')]);
    const asked = jev.calls.flatMap(call => Object.keys(call)).filter(id => id.startsWith('h'));
    expect(asked.sort()).toEqual(['h0_2', 'h1_2', 'h2_0', 'h2_1']);
  });

  it('gives pair checks both category meanings and discounts expected shared terms', async () => {
    const jev = fakeJev(() => 0.05);
    await modelAudit(textModel('[]', jev), [
      { key: 'city', group: 'Kansas City', value: 200, clue: 'A clue about Kansas.', answer: 'Kansas City' },
      { key: 'team', group: 'Kansas Jayhawks', value: 200, clue: 'A clue about the Jayhawks.', answer: 'Kansas Jayhawks' },
    ], new Map([
      ['Kansas City', 'The city of Kansas City, Missouri.'],
      ['Kansas Jayhawks', 'The University of Kansas athletic teams.'],
    ]));
    const question = jev.calls.flatMap(call => Object.entries(call)).find(([id]) => id === 'h0_1')?.[1];
    expect(question?.instructions).toMatchObject({
      clue_category: { name: 'Kansas City', meaning: 'The city of Kansas City, Missouri.' },
      answer_category: { name: 'Kansas Jayhawks', meaning: 'The University of Kansas athletic teams.' },
    });
    expect(question?.criteria?.false).toContain('shared category term');
  });
});

describe('JevClient', () => {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it('retries a rate-limited call and returns the answers', async () => {
    const fetcher = jest.fn()
      .mockResolvedValueOnce(reply(429, { detail: 'slow down' }))
      .mockResolvedValueOnce(reply(200, { answers: { ok: { type: 'noul', noul: 0.8 } } }));
    const client = new JevClient(async () => 'key', { fetcher });
    await expect(client.ask({}, { ok: { type: 'noul', instructions: 'Is it?' } }, 'test')).resolves.toEqual({
      ok: { type: 'noul', noul: 0.8 },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('surfaces a failed call as an error', async () => {
    const client = new JevClient(async () => 'key', { fetcher: jest.fn().mockResolvedValue(reply(401, { detail: 'bad key' })) });
    await expect(client.ask({}, {}, 'test')).rejects.toThrow(JevError);
  });
});
