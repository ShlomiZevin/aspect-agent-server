/** Types for voiceSettings.mjs (board #1072) — the client imports it through `@voice`. */

export interface VoiceSettingsShape {
  enabled: boolean;
  record?: boolean;
  readAloud?: boolean;
  voiceId?: string;
  language?: string;
  say?: Record<string, string>;
}

export interface ResolvedVoice {
  enabled: boolean;
  record: boolean;
  readAloud: boolean;
  voiceId: string;
  language: string;
  model: string;
  say: Record<string, string>;
}

export const DEFAULT_VOICE_ID: string;
export const DEFAULT_VOICE_NAME: string;
export const VOICE_MODEL: string;
export const LANGUAGES: readonly string[];
export const DEFAULT_LANGUAGE: string;
export const MAX_SAY_ENTRIES: number;
export const MAX_SAY_WORD: number;
export const MAX_SAY_SPOKEN: number;

export function resolveVoice(settings: VoiceSettingsShape | null | undefined): ResolvedVoice;
export function speechOf(settings: VoiceSettingsShape | null | undefined): { voiceId: string; model: string; language: string; say: Record<string, string> };
export function voiceProblems(settings: unknown): string[];
export function tidyVoice(settings: VoiceSettingsShape | null | undefined): VoiceSettingsShape | undefined;
