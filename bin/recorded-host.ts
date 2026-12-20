/**
 * Builds a recorded host's line library from a voice-line compilation the project is licensed to use:
 * cut on the compilation's silent separators, transcribe locally with whisper.cpp, sort lines into game moments
 * with Jev, then encode and upload the chosen clips. No text-to-speech is involved.
 *
 *   npx ts-node --transpile-only bin/recorded-host.ts cut --source <lines.mp3> --work <dir>
 *   npx ts-node --transpile-only bin/recorded-host.ts transcribe --work <dir> [--model <ggml.bin>]
 *   TYPESAFE_API_KEY=... npx ts-node --transpile-only bin/recorded-host.ts classify --work <dir>
 *   TYPESAFE_API_KEY=... npx ts-node --transpile-only bin/recorded-host.ts address --work <dir>
 *   npx ts-node --transpile-only bin/recorded-host.ts report --work <dir>
 *   npx ts-node --transpile-only bin/recorded-host.ts publish --source <lines.mp3> --work <dir> --bucket <HostAudioBucketName>
 *
 * Each stage caches its output in the work directory, so reruns only redo what changed. To drop a line after
 * listening, set its bucket to "none" in <dir>/verdicts.json and publish again; the next-best line takes its place.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { LIBRARY_PREFIX } from '../lambda/host/audio-store';
import { Cue } from '../lambda/host/cue-sheet';
import { HostGender, HostMoment, RECORDED_HOSTS } from '../lambda/host/hosts';
import { JevClient, JevQuestion } from '../lambda/question-bank/jev';
import {
  attributeTokens, Batch, Classified, Clip, dedupe, GENDERED_WORDS, packBatches, parseSilences, pickPerMoment, SEGMENT_RULES, Span,
  splitOnSeparators, spokenText, Token, joinFragments,
} from './recorded-host-lines';

const HOST = 'jason';
const SAMPLE_RATE = 16000;

/** What Jev sorts each line into. Jason's lines are too dry for value bands, so one bucket feeds several moments. */
const BUCKETS: Record<string, { criteria: string; moments: HostMoment[]; cap: number; maxS?: number }> = {
  welcome: {
    criteria: 'Kicks things off at the start: let\'s go, let\'s get going, here we go, let\'s do this, come on.',
    moments: ['welcome'], cap: 30, maxS: 6,
  },
  clue_copout: {
    criteria: 'Passes on a task and hands it to the others: all you, you got this, not doing that, your call, ' +
      'go ahead, knock yourself out, whatever, I\'m not reading that.',
    moments: ['clue_copout'], cap: 80,
  },
  pick: {
    criteria: 'Tells someone to hurry up and choose or get on with it: pick one, come on, let\'s go, any day now.',
    moments: ['pick_generic'], cap: 40,
  },
  correct: {
    criteria: 'Approves or agrees, as a reply to someone getting it right: yeah, nice, sure, okay, there it is, not bad.',
    moments: ['correct_low', 'correct_mid', 'correct_high', 'steal'], cap: 100,
  },
  wrong: {
    criteria: 'Disagrees or rejects, as a reply to someone getting it wrong: no, nope, I don\'t think so, ' +
      'come on, really?, wow, bad move.',
    moments: ['wrong_easy', 'wrong_resolved'], cap: 100,
  },
  invite: {
    criteria: 'Asks the room whether anyone else wants a go: anyone?, anybody?, who else?, someone?',
    moments: ['wrong_steal'], cap: 30,
  },
  nobody: {
    criteria: 'Unimpressed that nobody did anything: wow, okay then, great, seriously, nothing?',
    moments: ['nobody'], cap: 30,
  },
  ending: {
    criteria: 'Wraps things up and dismisses everyone: we\'re done, that\'s it, get out of here, see ya, later.',
    moments: ['final_close', 'final_blowout'], cap: 50, maxS: 6,
  },
  none: {
    criteria: 'Fits none of these, or only makes sense in its original situation: it mentions cops, guns, cars, ' +
      'driving, robbery, money grabs, drugs, a named person or place, a body, or something only that scene explains.',
    moments: [], cap: 0,
  },
};

/** Jev's choice must be this sure, and the line must be clearly fine to play at a party. */
const MIN_FIT = 0.55;
const MAX_BAD = 0.3;
/** Lines longer than this skip classification. Reactions are held to `REACTION_MAX_S`; the opener and closer may run longer. */
const CANDIDATE = { maxS: 6, maxWords: 16 } as const;
const REACTION_MAX_S = 4.5;

/**
 * Lines that call the player "girl", "lady", "him" and so on only play when the game is fairly sure of that
 * player's gender (see `decideNameGenders`), as extras on top of the neutral pool. Only moments aimed at one
 * player get them: the chooser for cop-outs, the answerer for reactions.
 */
const GENDERED = { buckets: ['clue_copout', 'correct', 'wrong'], cap: 15, minFit: 0.7 } as const;
const ADDRESSEES: Record<'anyone' | HostGender, string> = {
  anyone: 'Says nothing about the listener\'s gender, or only uses casual words like man, dude, bro, buddy or guys ' +
    'that people say to anyone.',
  female: 'Speaks to or about the listener as a woman or girl: girl, lady, she, her, ma\'am, sis.',
  male: 'Speaks to or about the listener as a man or boy: he, him, his, sir, son, my man, big guy.',
};

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : fallback;
  if (!value) throw new Error(`Pass --${name}`);
  return value;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 1));

/** 16-bit mono PCM samples of a WAV file (skips any extra header chunks). */
function wavSamples(path: string): Int16Array {
  const file = readFileSync(path);
  let offset = 12;
  while (offset < file.length) {
    const id = file.toString('ascii', offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    if (id === 'data') {
      const length = Math.min(size, file.length - offset - 8) >> 1;
      return new Int16Array(file.buffer, file.byteOffset + offset + 8, length);
    }
    offset += 8 + size + (size & 1);
  }
  throw new Error(`No audio data in ${path}`);
}

function wavFile(samples: Int16Array): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.length * 2, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24); header.writeUInt32LE(SAMPLE_RATE * 2, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(samples.length * 2, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]);
}

function cut(work: string, source: string) {
  mkdirSync(join(work, 'batches'), { recursive: true });
  const wav = join(work, 'full.wav');
  if (!existsSync(wav)) execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-i', source, '-ac', '1', '-ar', String(SAMPLE_RATE), wav]);
  const silenceLog = join(work, 'silence.txt');
  if (!existsSync(silenceLog)) {
    const result = execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-i', wav, '-af', 'silencedetect=noise=-70dB:d=0.12', '-f', 'null', '-'],
      { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 28 });
    writeFileSync(silenceLog, result);
  }
  const samples = wavSamples(wav);
  const duration = samples.length / SAMPLE_RATE;
  const spans = splitOnSeparators(parseSilences(readFileSync(silenceLog, 'utf8')), duration);
  const batches = packBatches(spans);
  const spacer = new Int16Array(Math.round(1.5 * SAMPLE_RATE));
  batches.forEach((batch, index) => {
    const parts = batch.clipIds.flatMap(id => {
      const span = spans[id];
      return [samples.subarray(Math.floor(span.start * SAMPLE_RATE), Math.ceil(span.end * SAMPLE_RATE)), spacer];
    });
    const joined = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) { joined.set(part, at); at += part.length; }
    writeFileSync(join(work, 'batches', `${String(index).padStart(5, '0')}.wav`), wavFile(joined));
  });
  writeJson(join(work, 'spans.json'), spans);
  writeJson(join(work, 'batches.json'), batches);
  console.log(`${spans.length} clips in ${batches.length} batches from ${(duration / 3600).toFixed(2)} h of audio`);
}

function transcribe(work: string, model: string) {
  const batches = readJson<Batch[]>(join(work, 'batches.json'));
  const spans = readJson<Span[]>(join(work, 'spans.json'));
  const files = batches.map((_, index) => join(work, 'batches', `${String(index).padStart(5, '0')}.wav`));
  const pending = files.filter(file => !existsSync(`${file}.json`));
  for (let start = 0; start < pending.length; start += 50) {
    const group = pending.slice(start, start + 50);
    execFileSync('whisper-cli', ['-m', model, '-l', 'en', '-ojf', '-np', '-nt', '-t', '8', '-nfa', '-dtw', 'large.v3.turbo',
      ...group.flatMap(file => ['-f', file])], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log(`transcribed ${Math.min(start + 50, pending.length)}/${pending.length} batches`);
  }
  const clips: Clip[] = [];
  batches.forEach((batch, index) => {
    const result = readJson<{ transcription: { tokens: { text: string; offsets: { from: number; to: number }; t_dtw?: number }[] }[] }>(`${files[index]}.json`);
    // DTW times (centiseconds) are accurate to the word; plain token offsets can lag a word behind.
    const tokens: Token[] = result.transcription.flatMap(segment => segment.tokens.map(token => token.t_dtw !== undefined && token.t_dtw >= 0
      ? { from: token.t_dtw / 100, to: token.t_dtw / 100, text: token.text }
      : { from: token.offsets.from / 1000, to: token.offsets.to / 1000, text: token.text }));
    const texts = attributeTokens(batch, batch.clipIds.map(id => spans[id].end - spans[id].start), tokens);
    batch.clipIds.forEach((id, i) => clips.push({ id, ...spans[id], text: texts[i] }));
  });
  writeJson(join(work, 'clips.json'), clips);
  console.log(`${clips.length} clips transcribed, ${clips.filter(clip => spokenText(clip.text)).length} with speech`);
}

function candidates(work: string): Clip[] {
  const clips = readJson<Clip[]>(join(work, 'clips.json'));
  return dedupe(joinFragments(clips)).filter(clip =>
    clip.end - clip.start <= CANDIDATE.maxS && spokenText(clip.text).split(' ').length <= CANDIDATE.maxWords);
}

interface Verdict { bucket: string; fit: number; bad: number }

async function classify(work: string) {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) throw new Error('TYPESAFE_API_KEY is not set');
  const jev = new JevClient(async () => key, { timeoutMs: 20000, attempts: 3 });
  const path = join(work, 'verdicts.json');
  const verdicts: Record<string, Verdict> = existsSync(path) ? readJson(path) : {};
  const pending = candidates(work).filter(clip => !verdicts[clip.id]);
  console.log(`${pending.length} lines to classify (${Object.keys(verdicts).length} cached)`);
  const state = {
    host: 'Jason hosts a party trivia game shown on a TV. He is dry, monotone and extremely brief; ' +
      'his lines are reused as reactions at fixed moments of the game. Profanity is fine.',
  };
  const criteria = Object.fromEntries(Object.entries(BUCKETS).map(([bucket, value]) => [bucket, value.criteria]));
  const groups: Clip[][] = [];
  for (let i = 0; i < pending.length; i += 12) groups.push(pending.slice(i, i + 12));
  let done = 0;
  const worker = async () => {
    for (let group = groups.shift(); group; group = groups.shift()) {
      const questions: Record<string, JevQuestion> = Object.fromEntries(group.flatMap((clip, index) => {
        const line = spokenText(clip.text).slice(0, 200);
        return [
          [`m${index}`, { type: 'choice', criteria,
            instructions: { question: 'At which moment of the trivia game could the host say this line, word for word?', line } }],
          [`b${index}`, { type: 'noul',
            instructions: { question: 'Would this line be a problem to play at a party?', line },
            criteria: {
              true: 'It contains a slur, sexual content aimed at someone, a threat of violence, or a reference to a crime.',
              false: 'It is ordinary speech, possibly with casual swearing.',
            } }],
        ] as [string, JevQuestion][];
      }));
      try {
        const answers = await jev.ask(state, questions, 'recorded-host');
        group.forEach((clip, index) => {
          const moment = answers[`m${index}`];
          const bad = answers[`b${index}`];
          if (moment?.type !== 'choice' || bad?.type !== 'noul') return;
          verdicts[clip.id] = { bucket: moment.choice, fit: moment.probabilities[moment.choice] ?? 0, bad: bad.noul };
        });
      } catch (error) {
        console.warn('Jev batch failed', error instanceof Error ? error.message : error);
      }
      done += group.length;
      if (done % 240 < 12) {
        writeJson(path, verdicts);
        console.log(`classified ${done}/${pending.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  writeJson(path, verdicts);
  console.log(`classified ${Object.keys(verdicts).length} lines`);
}

interface Addressee { to: 'anyone' | HostGender; fit: number }

/** Neutral lines per bucket, plus the gendered extras per bucket. */
function chosen(work: string): { neutral: Record<string, Clip[]>; gendered: Record<HostGender, Record<string, Clip[]>> } {
  const verdicts = readJson<Record<string, Verdict>>(join(work, 'verdicts.json'));
  const addressPath = join(work, 'addressees.json');
  const addressees: Record<string, Addressee> = existsSync(addressPath) ? readJson(addressPath) : {};
  const classified: Classified[] = candidates(work).flatMap(clip => {
    const verdict = verdicts[clip.id];
    const maxS = BUCKETS[verdict?.bucket ?? 'none']?.maxS ?? REACTION_MAX_S;
    return verdict && verdict.bad < MAX_BAD && clip.end - clip.start <= maxS ? [{ clip, moment: verdict.bucket, fit: verdict.fit }] : [];
  });
  // In player-facing buckets, a gendered-sounding line stays neutral only when Jev leans "anyone".
  const neutral = classified.filter(item => {
    if (!(GENDERED.buckets as readonly string[]).includes(item.moment) || !GENDERED_WORDS.test(spokenText(item.clip.text))) return true;
    const addressee = addressees[item.clip.id];
    return addressee?.to === 'anyone' && addressee.fit >= 0.5;
  });
  const caps = Object.fromEntries(Object.entries(BUCKETS).filter(([, value]) => value.cap).map(([bucket, value]) => [bucket, value.cap]));
  const genderCaps = Object.fromEntries(GENDERED.buckets.map(bucket => [bucket, GENDERED.cap]));
  const forGender = (gender: HostGender) => pickPerMoment(classified.filter(item => {
    const addressee = addressees[item.clip.id];
    return addressee?.to === gender && addressee.fit >= GENDERED.minFit;
  }), genderCaps, MIN_FIT);
  return { neutral: pickPerMoment(neutral, caps, MIN_FIT), gendered: { female: forGender('female'), male: forGender('male') } };
}

/** Asks Jev how each gendered-sounding line in a player-facing bucket treats the listener. */
async function address(work: string) {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) throw new Error('TYPESAFE_API_KEY is not set');
  const jev = new JevClient(async () => key, { timeoutMs: 20000, attempts: 3 });
  const verdicts = readJson<Record<string, Verdict>>(join(work, 'verdicts.json'));
  const path = join(work, 'addressees.json');
  const addressees: Record<string, Addressee> = existsSync(path) ? readJson(path) : {};
  const pending = candidates(work).filter(clip => !addressees[clip.id] &&
    (GENDERED.buckets as readonly string[]).includes(verdicts[clip.id]?.bucket ?? '') && GENDERED_WORDS.test(spokenText(clip.text)));
  console.log(`${pending.length} lines to check (${Object.keys(addressees).length} cached)`);
  const state = { context: 'Lines a game show host says to the player who just picked a trivia clue or answered one.' };
  for (let start = 0; start < pending.length; start += 24) {
    const group = pending.slice(start, start + 24);
    const answers = await jev.ask(state, Object.fromEntries(group.map((clip, index) => [`a${index}`, {
      type: 'choice', criteria: ADDRESSEES,
      instructions: { question: 'How does this line treat the listener\'s gender?', line: spokenText(clip.text) },
    } as JevQuestion])), 'recorded-host-address');
    group.forEach((clip, index) => {
      const answer = answers[`a${index}`];
      if (answer?.type === 'choice') addressees[clip.id] = { to: answer.choice as Addressee['to'], fit: answer.probabilities[answer.choice] ?? 0 };
    });
  }
  writeJson(path, addressees);
  const counts: Record<string, number> = {};
  for (const item of Object.values(addressees)) counts[item.to] = (counts[item.to] ?? 0) + 1;
  console.log('addressees', counts);
}

function report(work: string) {
  const { neutral, gendered } = chosen(work);
  const sections: [string, Clip[]][] = [
    ...Object.entries(neutral),
    ...Object.entries(gendered).flatMap(([gender, picks]) => Object.entries(picks).map(([bucket, clips]): [string, Clip[]] => [`${bucket}:${gender}`, clips])),
  ];
  const lines = sections.map(([bucket, clips]) =>
    `## ${bucket} (${clips.length})\n${clips.map(clip => `- ${spokenText(clip.text)}  _(${(clip.end - clip.start).toFixed(1)}s @${clip.start.toFixed(1)})_`).join('\n')}`);
  writeFileSync(join(work, 'report.md'), lines.join('\n\n') + '\n');
  for (const [bucket, clips] of sections) console.log(`${bucket.padEnd(20)} ${clips.length}`);
}

async function publish(work: string, source: string, bucket: string) {
  const { neutral: picks, gendered } = chosen(work);
  const s3 = new S3Client({});
  const encoded = join(work, 'encoded');
  mkdirSync(encoded, { recursive: true });
  const cues = new Map<number, Cue>();
  const encode = async (clip: Clip): Promise<Cue> => {
    const cached = cues.get(clip.id);
    if (cached) return cached;
    const start = Math.max(0, clip.start - SEGMENT_RULES.padS);
    const end = clip.end + SEGMENT_RULES.padS;
    const file = join(encoded, `${clip.id}.mp3`);
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', source,
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ac', '1', '-ar', '44100', '-b:a', '128k', file]);
    const audio = readFileSync(file);
    const digest = createHash('sha256').update(audio).digest('base64url').slice(0, 32);
    const key = `${LIBRARY_PREFIX}${HOST}/${digest}.mp3`;
    const ms = Math.round((end - start) * 1000);
    await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: audio, ContentType: 'audio/mpeg',
      CacheControl: 'public, max-age=31536000, immutable', Metadata: { 'duration-ms': String(ms) },
    }));
    const cue = { url: `/${key}`, ms };
    cues.set(clip.id, cue);
    return cue;
  };
  const library: Partial<Record<HostMoment, Cue[]>> = {};
  const manifest: Record<string, { text: string; start: number; end: number; url: string }[]> = {};
  for (const [name, clips] of Object.entries(picks)) {
    manifest[name] = [];
    for (const clip of clips) {
      const cue = await encode(clip);
      manifest[name].push({ text: spokenText(clip.text), start: clip.start, end: clip.end, url: cue.url });
      for (const moment of BUCKETS[name].moments) (library[moment] ??= []).push(cue);
    }
  }
  const genderedLibrary: Partial<Record<HostGender, Partial<Record<HostMoment, Cue[]>>>> = {};
  for (const [gender, buckets] of Object.entries(gendered) as [HostGender, Record<string, Clip[]>][]) {
    for (const [name, clips] of Object.entries(buckets)) {
      if (!clips.length) continue;
      manifest[`${name}:${gender}`] = [];
      for (const clip of clips) {
        const cue = await encode(clip);
        manifest[`${name}:${gender}`].push({ text: spokenText(clip.text), start: clip.start, end: clip.end, url: cue.url });
        for (const moment of BUCKETS[name].moments) ((genderedLibrary[gender] ??= {})[moment] ??= []).push(cue);
      }
    }
  }
  const preview = picks.welcome?.[0] ?? picks.correct?.[0];
  if (!preview) throw new Error('No preview line');

  const root = join(__dirname, '..');
  writeFileSync(join(root, 'lambda/host/recorded-library.ts'), `/**
 * Recorded hosts' line libraries. Generated by bin/recorded-host.ts; do not edit by hand.
 * Audio lives in the host audio bucket under host-audio/lib/<host>/; bin/recorded-host-${HOST}.json lists each line's text.
 */
import { Cue } from './cue-sheet';
import { HostGender, HostMoment } from './hosts';

export const RECORDED_LIBRARY: Record<string, Partial<Record<HostMoment, Cue[]>>> = ${JSON.stringify({ [HOST]: library }, null, 2)};

/** Extra lines for a player whose gender the game is fairly sure of, added to that moment's neutral pool. */
export const RECORDED_GENDERED: Record<string, Partial<Record<HostGender, Partial<Record<HostMoment, Cue[]>>>>> = ${JSON.stringify({ [HOST]: genderedLibrary }, null, 2)};
`);
  writeJson(join(root, `bin/recorded-host-${HOST}.json`), manifest);
  writePreview(root, HOST, (await encode(preview)).url);
  console.log(`Published ${cues.size} clips for ${RECORDED_HOSTS[HOST]?.name ?? HOST}`);
}

/** Sets one host's preview in the generated frontend preview map, keeping the others. */
export function writePreview(root: string, host: string, url: string) {
  const path = join(root, 'frontend/src/lib/hostPreviews.ts');
  const current = readFileSync(path, 'utf8');
  const previews = JSON.parse(current.slice(current.indexOf('{'), current.lastIndexOf('}') + 1)) as Record<string, string>;
  previews[host] = url;
  writeFileSync(path, `/** Generated by bin/host-library.ts and bin/recorded-host.ts; do not edit by hand. */
export const HOST_PREVIEWS: Record<string, string> = ${JSON.stringify(previews, null, 2)};
`);
}

async function main() {
  const stage = process.argv[2];
  const work = arg('work');
  if (stage === 'cut') cut(work, arg('source'));
  else if (stage === 'transcribe') transcribe(work, arg('model', join(homedir(), '.cache/whisper/ggml-large-v3-turbo.bin')));
  else if (stage === 'classify') await classify(work);
  else if (stage === 'address') await address(work);
  else if (stage === 'report') report(work);
  else if (stage === 'publish') await publish(work, arg('source'), arg('bucket'));
  else throw new Error('Stage must be cut, transcribe, classify, address, report or publish');
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
