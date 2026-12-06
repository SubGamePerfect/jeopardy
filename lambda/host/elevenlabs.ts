import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const ENDPOINT = 'https://api.elevenlabs.io/v1/text-to-speech';

export interface VoiceSettings {
  stability: number;
  similarity_boost: number;
  /** 0.7–1.2; Flash models honour it, v4 currently ignores it. */
  speed?: number;
}

export interface SpeechRequest {
  voiceId: string;
  modelId: string;
  text: string;
  settings: VoiceSettings;
  outputFormat?: string;
  seed?: number;
  previousText?: string;
  nextText?: string;
  environmentId?: string;
}

export interface Speech {
  audio: Buffer;
  characters: number;
  latencyMs: number;
}

export interface SpeechSynthesizer {
  synthesize(request: SpeechRequest, label: string, timeoutMs?: number): Promise<Speech>;
}

export class ElevenLabsError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ElevenLabsError';
  }
}

export class ElevenLabsClient implements SpeechSynthesizer {
  constructor(
    private readonly apiKey: () => Promise<string>,
    private readonly options: { fetcher?: typeof fetch; timeoutMs?: number; attempts?: number } = {},
  ) {}

  async synthesize(request: SpeechRequest, label: string, timeoutMs?: number): Promise<Speech> {
    const started = Date.now();
    const key = await this.apiKey();
    const fetcher = this.options.fetcher ?? fetch;
    const attempts = this.options.attempts ?? 3;
    const format = request.outputFormat ?? 'mp3_44100_128';
    const body = JSON.stringify({
      text: request.text,
      model_id: request.modelId,
      voice_settings: request.settings,
      apply_text_normalization: 'auto',
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.previousText ? { previous_text: request.previousText } : {}),
      ...(request.nextText ? { next_text: request.nextText } : {}),
      ...(request.environmentId ? { audio_effects: { environment_id: request.environmentId } } : {}),
    });
    let response: Response | undefined;
    for (let attempt = 0; attempt < attempts; attempt++) {
      response = await fetcher(`${ENDPOINT}/${encodeURIComponent(request.voiceId)}?output_format=${format}`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body,
        signal: AbortSignal.timeout(timeoutMs ?? this.options.timeoutMs ?? 15000),
      });
      if (response.status !== 429 && response.status < 500) break;
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
    }
    if (!response!.ok) {
      const detail = await response!.text().catch(() => '');
      throw new ElevenLabsError(`ElevenLabs returned ${response!.status}: ${detail.slice(0, 200)}`, response!.status);
    }
    const audio = Buffer.from(await response!.arrayBuffer());
    const characters = Number(response!.headers.get('x-character-count')) || request.text.length;
    const latencyMs = Date.now() - started;
    console.log(JSON.stringify({ type: 'tts_call', label, model: request.modelId, characters, bytes: audio.length, latencyMs }));
    return { audio, characters, latencyMs };
  }
}

let shared: ElevenLabsClient | undefined;

/** The ElevenLabs client for this Lambda, or undefined when no key parameter is configured. The key is never logged. */
export function elevenLabsFromEnvironment(): ElevenLabsClient | undefined {
  const parameter = process.env.ELEVENLABS_API_KEY_PARAMETER;
  if (!parameter) return undefined;
  if (shared) return shared;
  let key: Promise<string> | undefined;
  const load = () => {
    key ??= new SSMClient({}).send(new GetParameterCommand({ Name: parameter, WithDecryption: true }))
      .then(result => {
        const value = result.Parameter?.Value?.trim();
        if (!value) throw new ElevenLabsError('ElevenLabs API key parameter is empty');
        return value;
      })
      .catch(error => {
        key = undefined;
        throw error;
      });
    return key;
  };
  shared = new ElevenLabsClient(load);
  return shared;
}

/** Estimated MP3 duration from a constant-bitrate encoding, so no audio parsing is needed. */
export function mp3DurationMs(bytes: number, kbps = 128): number {
  return Math.round((bytes * 8) / kbps);
}
