import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { QuickGame } from '../game/quick-game';
import { decideGoodPuns, decideNameGenders, decideSpeakableLines, decideSpeakableNames } from '../question-bank/decisions';
import { DecisionModel } from '../question-bank/jev';
import { RenderedLine } from './audio-store';
import { clueKey, Cue, CueSheet, NAME_TEMPLATES, nameLine } from './cue-sheet';
import { HostGender, HostPersona, hostPersona, recordedHost } from './hosts';
import { HOST_LIBRARY } from './library';
import { RECORDED_GENDERED, RECORDED_LIBRARY } from './recorded-library';
import { fallbackIntro, GameScript, ScriptClue } from './script';
import { clueBody, clueCallout } from './speech-text';

export const HOST_LIMITS = {
  /** Most characters one game may render; anything past it falls back to library lines or silence. */
  roomCharacters: 6000,
  /** Parallel ElevenLabs requests per game; Starter allows 3 at once. */
  concurrency: 3,
} as const;

export interface HostDeps {
  ddb: DynamoDBDocumentClient;
  table: string;
  render(persona: HostPersona, text: string, label: string): Promise<RenderedLine>;
  writeScript(persona: HostPersona, categories: string[], clues: ScriptClue[]): Promise<GameScript | undefined>;
  jev?: DecisionModel;
  monthlyCharacterLimit: number;
  now: () => number;
}

interface Task {
  text: string;
  label: string;
  apply(sheet: CueSheet, cue: Cue): void;
}

export function usageKey(now: number) {
  return { PK: 'HOST_USAGE', SK: new Date(now).toISOString().slice(0, 7) };
}

export async function monthlyUsage(deps: HostDeps): Promise<number> {
  const result = await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: usageKey(deps.now()) }));
  return Number(result.Item?.characters ?? 0);
}

export async function addUsage(deps: HostDeps, characters: number): Promise<void> {
  if (characters <= 0) return;
  await deps.ddb.send(new UpdateCommand({
    TableName: deps.table, Key: usageKey(deps.now()),
    UpdateExpression: 'ADD characters :c',
    ExpressionAttributeValues: { ':c': characters },
  }));
}

/** Render order: what's heard first is rendered first, so a slow game start still opens with a voice. */
export function hostTasks(game: QuickGame, intro: string, puns: Record<string, string>, speakable: ReadonlySet<string>): Task[] {
  const tasks: Task[] = [{ text: intro, label: 'intro', apply: (sheet, cue) => { sheet.intro = cue; } }];
  const players = game.players.filter(player => speakable.has(player.name));
  const questions = game.board
    .flatMap(category => category.questions.map(question => ({ category, question })))
    .sort((a, b) => a.question.value - b.question.value);
  for (const { category, question } of questions) {
    const key = clueKey(category.slug, question.value);
    tasks.push({
      text: clueCallout(category.name, question.value), label: 'callout',
      apply: (sheet, cue) => { sheet.callouts[key] = cue; },
    }, {
      text: clueBody(question.clue), label: 'clue',
      apply: (sheet, cue) => { sheet.clues[key] = cue; },
    });
  }
  for (const player of players) {
    tasks.push({
      text: nameLine(NAME_TEMPLATES.winner[0], player.name), label: 'winner',
      apply: (sheet, cue) => { (sheet.names[player.name] ??= {}).winner = cue; },
    });
  }
  for (const { category, question } of questions) {
    const line = puns[question.id];
    if (line) tasks.push({ text: line, label: 'pun', apply: (sheet, cue) => { sheet.puns[clueKey(category.slug, question.value)] = cue; } });
  }
  return tasks;
}

async function saveSheet(deps: HostDeps, roomCode: string, sheet: CueSheet): Promise<void> {
  await deps.ddb.send(new UpdateCommand({
    TableName: deps.table, Key: { PK: `ROOM#${roomCode}`, SK: 'HOST' },
    UpdateExpression: 'SET #intro = :intro, #names = :names, #callouts = :callouts, #clues = :clues, #puns = :puns, #characters = :characters, #status = :status',
    ConditionExpression: '#streamId = :streamId',
    ExpressionAttributeNames: {
      '#intro': 'intro', '#names': 'names', '#callouts': 'callouts', '#clues': 'clues', '#puns': 'puns',
      '#characters': 'characters', '#status': 'status', '#streamId': 'streamId',
    },
    ExpressionAttributeValues: {
      ':intro': sheet.intro ?? null, ':names': sheet.names, ':callouts': sheet.callouts, ':clues': sheet.clues, ':puns': sheet.puns,
      ':characters': sheet.characters, ':status': sheet.status, ':streamId': sheet.streamId,
    },
  }));
}

/** Puns that aren't clearly wordplay, or that mock the player, are dropped; a failed check drops them all. */
async function keepGoodPuns(deps: HostDeps, script: GameScript, clues: ScriptClue[]): Promise<GameScript> {
  const candidates = Object.fromEntries(Object.entries(script.puns).flatMap(([id, line]) => {
    const clue = clues.find(candidate => candidate.id === id);
    return clue ? [[id, { line, clue: clue.clue, answer: clue.answer }]] : [];
  }));
  const keep = deps.jev
    ? await decideGoodPuns(deps.jev, candidates).catch(error => {
      console.warn('Pun check failed; the host will skip puns', { error: error instanceof Error ? error.message : error });
      return new Set<string>();
    })
    : new Set<string>();
  return { ...script, puns: Object.fromEntries(Object.entries(script.puns).filter(([id]) => keep.has(id))) };
}

/**
 * A player-written board could otherwise make the host voice say anything, so every line built from its text
 * (clues, callouts, the script's intro and puns) and every answer must clear a Jev screen. Winner lines are
 * built from names that already passed `decideSpeakableNames`. A failed check silences all of it.
 */
async function screenUserWritten(deps: HostDeps, game: QuickGame, tasks: Task[]): Promise<{ tasks: Task[]; reveals: string[] }> {
  const lines: Record<string, string> = {};
  tasks.forEach((task, index) => { if (task.label !== 'winner') lines[`t${index}`] = task.text; });
  for (const question of game.board.flatMap(category => category.questions)) lines[`a${question.id}`] = question.answer;
  const cleared = deps.jev
    ? await decideSpeakableLines(deps.jev, lines).catch(error => {
      console.warn('Speech screen failed; the host will not read this board', { error: error instanceof Error ? error.message : error });
      return new Set<string>();
    })
    : new Set<string>();
  return {
    tasks: tasks.filter((task, index) => task.label === 'winner' || cleared.has(`t${index}`)),
    reveals: game.board.flatMap(category => category.questions).filter(question => cleared.has(`a${question.id}`)).map(question => question.id),
  };
}

/**
 * Writes the room's cue sheet and pre-renders the game's spoken lines. Safe to run twice for the same game:
 * a sheet that already exists for this event stream is left alone.
 */
export async function prepareHost(deps: HostDeps, roomCode: string): Promise<CueSheet | undefined> {
  const room = (await deps.ddb.send(new GetCommand({
    TableName: deps.table, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
  }))).Item;
  const choice = room?.quickSettings?.host;
  const persona = hostPersona(choice);
  const recorded = recordedHost(choice);
  const game = room?.quickSession?.game as QuickGame | undefined;
  const streamId = room?.quickSession?.eventStreamId;
  if (!room || room.mode !== 'quick' || room.status !== 'active' || !(persona || recorded) || !game || typeof streamId !== 'string') {
    return undefined;
  }
  const hostId = persona?.id ?? recorded!.id;
  const gendered = recorded ? RECORDED_GENDERED[hostId] : undefined;
  const genderedNames: CueSheet['names'] = {};
  if (gendered && Object.keys(gendered).length && deps.jev) {
    const genders = await decideNameGenders(deps.jev, game.players.map(player => player.name)).catch(error => {
      console.warn('Name gender check failed; the host will use neutral lines', { error: error instanceof Error ? error.message : error });
      return new Map<string, HostGender>();
    });
    for (const [name, gender] of genders) genderedNames[name] = { gender };
  }
  const sheet: CueSheet = {
    host: hostId, streamId, status: recorded ? 'ready' : 'preparing',
    ...(recorded ? { recorded: true } : {}),
    library: (recorded ? RECORDED_LIBRARY[hostId] : HOST_LIBRARY[hostId]) ?? {},
    ...(gendered && Object.keys(genderedNames).length ? { gendered } : {}),
    names: genderedNames, callouts: {}, clues: {}, puns: {}, reveals: {}, characters: 0,
  };
  try {
    await deps.ddb.send(new PutCommand({
      TableName: deps.table,
      Item: { PK: `ROOM#${roomCode}`, SK: 'HOST', ttl: room.ttl, ...sheet },
      ConditionExpression: 'attribute_not_exists(PK) OR streamId <> :streamId',
      ExpressionAttributeValues: { ':streamId': streamId },
    }));
  } catch (error) {
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
    throw error;
  }
  if (!persona) {
    console.log(JSON.stringify({ type: 'host_prepared', roomCode, host: hostId, recorded: true, characters: 0, gendered: Object.keys(genderedNames).length }));
    return sheet;
  }
  const remaining = deps.monthlyCharacterLimit - await monthlyUsage(deps);
  const budget = Math.min(HOST_LIMITS.roomCharacters, remaining);
  if (budget <= 0) {
    console.warn(JSON.stringify({ type: 'host_budget_exhausted', roomCode, remaining }));
    sheet.status = 'ready';
    await saveSheet(deps, roomCode, sheet);
    return sheet;
  }
  const categories = game.board.map(category => category.name);
  const clues: ScriptClue[] = game.board.flatMap(category => category.questions.map(question => ({
    id: question.id, category: category.name, value: question.value, clue: question.clue, answer: question.answer,
  })));
  const names = game.players.map(player => player.name);
  const [script, speakable] = await Promise.all([
    deps.writeScript(persona, categories, clues).catch(error => {
      console.warn('Host script failed; using the fallback intro', { error: error instanceof Error ? error.message : error });
      return undefined;
    }).then(written => written && keepGoodPuns(deps, written, clues)),
    deps.jev
      ? decideSpeakableNames(deps.jev, names).catch(error => {
        console.warn('Name check failed; the host will not say names', { error: error instanceof Error ? error.message : error });
        return new Set<string>();
      })
      : Promise.resolve(new Set<string>()),
  ]);
  let tasks = hostTasks(game, script?.intro ?? fallbackIntro(categories), script?.puns ?? {}, speakable);
  if (room.quickSession.questionSource === 'set') {
    const screened = await screenUserWritten(deps, game, tasks);
    tasks = screened.tasks;
    sheet.speakableReveals = screened.reveals;
    try {
      await deps.ddb.send(new UpdateCommand({
        TableName: deps.table, Key: { PK: `ROOM#${roomCode}`, SK: 'HOST' },
        UpdateExpression: 'SET speakableReveals = :reveals', ConditionExpression: 'streamId = :streamId',
        ExpressionAttributeValues: { ':reveals': screened.reveals, ':streamId': streamId },
      }));
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
      throw error;
    }
  }
  let reserved = 0;
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++];
      if (reserved + task.text.length > budget) continue;
      reserved += task.text.length;
      try {
        const line = await deps.render(persona, task.text, `${roomCode}:${task.label}`);
        task.apply(sheet, { url: line.url, ms: line.durationMs });
        sheet.characters += line.characters;
        await saveSheet(deps, roomCode, sheet);
      } catch (error) {
        if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return;
        console.warn('Host line failed', { label: task.label, error: error instanceof Error ? error.message : error });
      }
    }
  };
  await Promise.all(Array.from({ length: HOST_LIMITS.concurrency }, worker));
  sheet.status = 'ready';
  await saveSheet(deps, roomCode, sheet).catch(error => {
    if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
  });
  await addUsage(deps, sheet.characters);
  console.log(JSON.stringify({
    type: 'host_prepared', roomCode, host: persona.id, characters: sheet.characters, lines: tasks.length,
    puns: Object.keys(sheet.puns).length, names: speakable.size, scriptModel: script?.model ?? null,
  }));
  return sheet;
}
