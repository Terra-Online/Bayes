import { normalizeTranslationLanguage } from "@/services/translation/languages";

export type TargetDescriptor = {
  textHash: string;
  targetLanguage: string;
  glossaryKey: string;
  glossaryVersion: string;
};

export type CacheDescriptor = TargetDescriptor & {
  sourceLanguage: string;
};

export type CacheKeys = {
  cacheKey: string;
  flowVersion: string;
};

export function normalizeTextForTranslationCache(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ");
}

export function buildTargetDescriptor(input: TargetDescriptor): TargetDescriptor {
  return {
    ...input,
    targetLanguage: normalizeTranslationLanguage(input.targetLanguage),
    glossaryVersion: input.glossaryKey ? input.glossaryVersion : "g0",
  };
}

// Descriptors contain identity data only. Derive the persisted key format at
// storage access, keeping the existing D1 and KV strings compatible.
function translationFlow(input: TargetDescriptor, source: string): string {
  return `translate:v1:${input.glossaryVersion}:google-v3:${source}:${input.targetLanguage}`;
}

export function buildDetectionKey(input: TargetDescriptor): string {
  return `${translationFlow(input, "detect")}:${input.textHash}`;
}

export function buildTranslationKeys(input: CacheDescriptor): CacheKeys {
  const flowVersion = translationFlow(input, input.sourceLanguage);
  return {
    cacheKey: `${flowVersion}:${input.textHash}`,
    flowVersion,
  };
}
