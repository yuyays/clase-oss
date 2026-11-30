import { processingEnv } from '../env.js';

import {
  generateWithAnthropicDetailed,
  parseWithAnthropic,
  parseWithAnthropicDetailed,
} from './anthropic.js';
import {
  generateWithOpenAiDetailed,
  parseWithOpenAi,
  parseWithOpenAiDetailed,
  parseWithOpenAiFileDetailed,
} from './openai.js';
import type { LlmParseResult } from './types.js';

export const parseQuestionsWithLlm = async (input: { text: string; signal?: AbortSignal }) => {
  const provider = processingEnv.llmProvider;
  const model = processingEnv.llmModel;

  if (provider === 'anthropic') {
    return parseWithAnthropic({ text: input.text, model, signal: input.signal });
  }

  return parseWithOpenAi({ text: input.text, model, signal: input.signal });
};

export const parseQuestionsWithLlmDetailed = async (input: {
  signal?: AbortSignal;
  text: string;
}): Promise<LlmParseResult> => {
  const provider = processingEnv.llmProvider;
  const model = processingEnv.llmModel;

  if (provider === 'anthropic') {
    return parseWithAnthropicDetailed({ text: input.text, model, signal: input.signal });
  }

  return parseWithOpenAiDetailed({ text: input.text, model, signal: input.signal });
};

export const parseQuestionsWithLlmFileDetailed = async (input: {
  signal?: AbortSignal;
  fileBuffer: Buffer;
  fileName: string;
  mimeType: string;
}): Promise<LlmParseResult> => {
  const provider = processingEnv.llmProvider;
  const model = processingEnv.llmModel;

  if (provider === 'anthropic') {
    throw new Error('Anthropic file parsing is not supported');
  }

  return parseWithOpenAiFileDetailed({
    signal: input.signal,
    fileBuffer: input.fileBuffer,
    fileName: input.fileName,
    mimeType: input.mimeType,
    model,
  });
};

export const generateQuestionWithLlmDetailed = async (input: {
  signal?: AbortSignal;
  prompt: string;
}): Promise<LlmParseResult> => {
  const provider = processingEnv.llmProvider;
  const model = processingEnv.llmModel;

  if (provider === 'anthropic') {
    return generateWithAnthropicDetailed({ prompt: input.prompt, model, signal: input.signal });
  }

  return generateWithOpenAiDetailed({ prompt: input.prompt, model, signal: input.signal });
};
