import { createHash } from 'crypto';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mp3DurationMs, SpeechSynthesizer } from './elevenlabs';
import { HostPersona } from './hosts';

/** A rendered line: `url` is a site-relative path served by CloudFront from the host audio bucket. */
export interface RenderedLine {
  url: string;
  durationMs: number;
  /** Characters billed for this call; 0 when the clip was already cached. */
  characters: number;
}

export const DYNAMIC_PREFIX = 'host-audio/c/';
export const LIBRARY_PREFIX = 'host-audio/lib/';

/** Same voice, model, settings and text always produce the same key, so a clip is only ever paid for once. */
export function lineKey(persona: HostPersona, text: string, prefix = DYNAMIC_PREFIX): string {
  const digest = createHash('sha256')
    .update([persona.voiceId, persona.modelId, persona.settings.stability, persona.settings.similarity_boost,
      ...(persona.settings.speed === undefined ? [] : [`speed=${persona.settings.speed}`]), text].join('|'))
    .digest('base64url')
    .slice(0, 32);
  return `${prefix}${persona.id}/${digest}.mp3`;
}

export class AudioStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly tts: SpeechSynthesizer,
  ) {}

  /** `key` defaults to the content-addressed game cache; library clips pass their own under `LIBRARY_PREFIX`. */
  async render(persona: HostPersona, text: string, label: string, key = lineKey(persona, text)): Promise<RenderedLine> {
    const cached = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }))
      .catch((error: { name?: string; $metadata?: { httpStatusCode?: number } }) => {
        if (error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404) return undefined;
        throw error;
      });
    const cachedMs = Number(cached?.Metadata?.['duration-ms']);
    if (cached && cachedMs > 0) return { url: `/${key}`, durationMs: cachedMs, characters: 0 };
    const speech = await this.tts.synthesize({
      voiceId: persona.voiceId, modelId: persona.modelId, settings: persona.settings, text,
    }, label);
    const durationMs = mp3DurationMs(speech.audio.length);
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: speech.audio, ContentType: 'audio/mpeg',
      CacheControl: 'public, max-age=31536000, immutable', Metadata: { 'duration-ms': String(durationMs) },
    }));
    return { url: `/${key}`, durationMs, characters: speech.characters };
  }
}
