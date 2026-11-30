import 'dotenv/config';

import { z } from 'zod';

const envSchema = z.object({
  LLM_MODE: z.enum(['chunk', 'truncate']).optional().default('chunk'),
  LLM_CHUNK_SIZE: z.coerce.number().int().min(500).max(100000).default(10000),
  LLM_PROVIDER: z.enum(['openai', 'anthropic']).default('openai'),
  LLM_MODEL: z.string().optional().default('gpt-5-nano-2025-08-07'),
  OPENAI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const errors = parsed.error.flatten().fieldErrors as Record<string, string[] | undefined>;
  const message = Object.entries(errors)
    .map(([key, value]) => `${key}: ${value?.join(', ') ?? 'invalid'}`)
    .join('; ');

  throw new Error(`Invalid environment variables: ${message}`);
}

export const processingEnv = {
  llmMode: parsed.data.LLM_MODE,
  llmChunkSize: parsed.data.LLM_CHUNK_SIZE,
  llmProvider: parsed.data.LLM_PROVIDER,
  llmModel: parsed.data.LLM_MODEL,
  openAiApiKey: parsed.data.OPENAI_API_KEY,
  anthropicApiKey: parsed.data.ANTHROPIC_API_KEY,
};
