/**
 * Renders host probe clips so a person can compare models, stability and reverb by ear:
 *   set -a; . ./.env; set +a; npx ts-node --transpile-only bin/host-probe.ts <outDir>
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ElevenLabsClient, SpeechRequest } from '../lambda/host/elevenlabs';

const CHRIS = '3An3lZJSHGg4wP3d48sQ';
const lines: Record<string, string> = {
  welcome: "[excited] Welcome to Jeopardy! I'm Chris... and tonight, one of you is going home a genius. [chuckles] The rest of you? Going home.",
  roast: '[sighs] Wow. That was the four hundred dollar clue. [sarcastic] Somebody did NOT pay attention in school.',
  hype: '[impressed] Oh, come ON! A thousand dollars, nailed it. [laughs] Okay, show-off.',
  pick: "Alright Maya... the board's yours.",
  clue: 'Geography, for six hundred dollars. This river, the longest in South America, carries more water than any other on Earth.',
};

async function main() {
  const out = process.argv[2] ?? 'host-probe';
  mkdirSync(out, { recursive: true });
  const client = new ElevenLabsClient(async () => process.env.ELEVENLABS_API_KEY!);
  const variants: [string, Partial<SpeechRequest>, string[]][] = [
    ['v4-s50', { modelId: 'eleven_v4', settings: { stability: 0.5, similarity_boost: 0.8 } }, Object.keys(lines)],
    ['turbo-s50', { modelId: 'eleven_v4_turbo', settings: { stability: 0.5, similarity_boost: 0.8 } }, Object.keys(lines)],
    ['turbo-s30', { modelId: 'eleven_v4_turbo', settings: { stability: 0.3, similarity_boost: 0.8 } }, ['roast', 'hype']],
    ['turbo-s50-room', { modelId: 'eleven_v4_turbo', settings: { stability: 0.5, similarity_boost: 0.8 }, environmentId: 'big_room' }, ['welcome']],
  ];
  let characters = 0;
  for (const [name, variant, keys] of variants) {
    for (const key of keys) {
      try {
        const speech = await client.synthesize({ voiceId: CHRIS, text: lines[key], ...variant } as SpeechRequest, `probe:${name}:${key}`);
        characters += speech.characters;
        writeFileSync(join(out, `${name}-${key}.mp3`), speech.audio);
      } catch (error) {
        console.log(name, key, 'FAILED', (error as Error).message);
      }
    }
  }
  console.log('total characters', characters);
}

main();
