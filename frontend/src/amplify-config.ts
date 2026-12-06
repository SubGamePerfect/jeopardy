/**
 * Runtime configuration. Deployed sites read /config.json, which the CDK stack
 * writes from its own resources. Local dev (no config.json) falls back to the
 * Vite env variables in frontend/.env.local.
 */

export interface RuntimeConfig {
  userPoolId: string;
  userPoolClientId: string;
  apiUrl: string;
  wsUrl: string;
  quickGameEnabled: boolean;
  hostVoiceEnabled?: boolean;
}

export let API_URL = import.meta.env.VITE_API_URL as string;
export let WS_URL = import.meta.env.VITE_WS_URL as string;
export let QUICK_GAME_ENABLED = import.meta.env.VITE_QUICK_GAME_ENABLED === 'true';
export let HOST_VOICE_ENABLED = import.meta.env.VITE_HOST_VOICE_ENABLED === 'true';

export const amplifyConfig = {
  Auth: {
    Cognito: {
      userPoolId: import.meta.env.VITE_USER_POOL_ID as string,
      userPoolClientId: import.meta.env.VITE_USER_POOL_CLIENT_ID as string,
      signUpVerificationMethod: 'code' as const,
    },
  },
};

function isRuntimeConfig(value: unknown): value is RuntimeConfig {
  const c = value as Partial<RuntimeConfig> | null;
  return !!c && typeof c.userPoolId === 'string' && typeof c.userPoolClientId === 'string'
    && typeof c.apiUrl === 'string' && typeof c.wsUrl === 'string';
}

export async function loadRuntimeConfig(): Promise<void> {
  let config: unknown;
  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    if (!res.ok || !res.headers.get('content-type')?.includes('json')) return;
    config = await res.json();
  } catch {
    return;
  }
  if (!isRuntimeConfig(config)) return;
  amplifyConfig.Auth.Cognito.userPoolId = config.userPoolId;
  amplifyConfig.Auth.Cognito.userPoolClientId = config.userPoolClientId;
  API_URL = config.apiUrl;
  WS_URL = config.wsUrl;
  QUICK_GAME_ENABLED = config.quickGameEnabled === true;
  HOST_VOICE_ENABLED = config.hostVoiceEnabled === true;
}
