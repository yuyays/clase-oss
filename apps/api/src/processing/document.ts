import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import { questionPayloadSchema } from '@clase/shared';
import { processingEnv } from './env.js';
import { parseQuestionsWithLlmDetailed, parseQuestionsWithLlmFileDetailed } from './llm/index.js';
import type { AssessmentMeta, ParsedQuestion } from './llm/types.js';
const pageMarkerRegex = /^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/i;
const pageFractionRegex = /^\s*\d+\s*\/\s*\d+\s*$/;
const bracketOnlyLineRegex = /^\[[^\]]+\]$/;
const japaneseSectionTitleRegex = /^【[^】]+】$/;

const parseAssetText = async (input: { mimeType: string; buffer: Buffer }) => {
  if (input.mimeType === 'application/pdf') {
    const pdfParseStart = performance.now();
    const parser = new PDFParse({ data: input.buffer });
    let parsed;
    try {
      parsed = await parser.getText();
    } finally {
      await parser.destroy();
    }
    const pdfParseDurationMs = Math.round(performance.now() - pdfParseStart);

    return { text: parsed.text, parser: 'pdf', pdfParseDurationMs } as const;
  }

  if (
    input.mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    const parsed = await mammoth.extractRawText({ buffer: input.buffer });
    return { text: parsed.value, parser: 'docx' } as const;
  }

  if (input.mimeType === 'image/jpeg' || input.mimeType === 'image/png') {
    throw new Error('Image parsing is not supported without OCR');
  }

  throw new Error('Unsupported file type for parsing');
};

type NormalizedQuestion = {
  type: 'multiple_choice' | 'true_false' | 'short_answer' | 'written' | 'other';
  prompt: string;
  choices: string[] | null;
  correctAnswer: { label: string | null; text: string | null };
  points: number | null;
  orderIndex: number;
};

const QUESTION_TYPES = new Set<NormalizedQuestion['type']>([
  'multiple_choice',
  'true_false',
  'short_answer',
  'written',
  'other',
]);

const normalizeQuestion = (item: ParsedQuestion, index: number): NormalizedQuestion | null => {
  const type = QUESTION_TYPES.has(item.type) ? item.type : 'written';
  const isChoice = type === 'multiple_choice' || type === 'true_false';
  const choices = isChoice
    ? Array.isArray(item.choices)
      ? item.choices
          .filter((choice) => typeof choice === 'string')
          .map((choice) => choice.trim())
          .filter(Boolean)
      : []
    : null;
  const prompt =
    typeof item.prompt === 'string' ? stripChoiceArtifactsFromPrompt(item.prompt, choices) : '';
  if (!prompt) return null;

  let correctAnswer = { label: null, text: null } as { label: string | null; text: string | null };
  if (item.correctAnswer && typeof item.correctAnswer === 'object') {
    const value = item.correctAnswer as { label?: string | null; text?: string | null };
    correctAnswer = {
      label: value.label ?? null,
      text: value.text ?? null,
    };
  } else if (typeof item.correctAnswer === 'string') {
    correctAnswer = { label: item.correctAnswer, text: null };
  }

  const points =
    typeof item.points === 'number' && Number.isFinite(item.points)
      ? Math.trunc(item.points)
      : null;

  return {
    type,
    prompt,
    choices,
    correctAnswer,
    points,
    orderIndex: index + 1,
  };
};

const normalizeQuestions = (items: ParsedQuestion[]) =>
  items
    .map((item, index) => normalizeQuestion(item, index))
    .filter((item): item is NormalizedQuestion => Boolean(item));

type ParseConfidence = {
  pass: boolean;
  reason: string;
  parsedCount: number;
  normalizedCount: number;
  validCount: number;
  validRatio: number;
};

const MIN_CONFIDENT_QUESTIONS = 1;
const MIN_CONFIDENT_VALID_RATIO = 0.8;
const MIN_TEXT_ATTEMPT_CHARS = 200;
const MIN_TEXT_SIGNAL_RATIO = 0.35;
const MIN_PROMPT_CHARS = 16;
const MIN_QUESTION_COUNT_GUARD = 22;
const QUESTION_COUNT_GUARD_DIVISOR = 1200;
const TEXT_CHUNK_OVERLAP_CHARS = 300;

const scoreTextSignalRatio = (input: string) => {
  const compact = input.replace(/\s+/g, '');
  if (!compact) {
    return 0;
  }

  const informativeChars = compact.match(/[A-Za-z0-9\u3040-\u30ff\u3400-\u9fff]/g)?.length ?? 0;
  return informativeChars / compact.length;
};

const evaluateParseConfidence = (items: ParsedQuestion[]): ParseConfidence => {
  const normalized = normalizeQuestions(items);
  const validCount = normalized.filter(
    (item) => questionPayloadSchema.safeParse(item).success,
  ).length;
  const normalizedCount = normalized.length;
  const validRatio = normalizedCount > 0 ? validCount / normalizedCount : 0;

  if (normalizedCount < MIN_CONFIDENT_QUESTIONS) {
    return {
      pass: false,
      reason: 'insufficient_questions',
      parsedCount: items.length,
      normalizedCount,
      validCount,
      validRatio,
    };
  }

  if (validRatio < MIN_CONFIDENT_VALID_RATIO) {
    return {
      pass: false,
      reason: 'low_valid_ratio',
      parsedCount: items.length,
      normalizedCount,
      validCount,
      validRatio,
    };
  }

  return {
    pass: true,
    reason: 'ok',
    parsedCount: items.length,
    normalizedCount,
    validCount,
    validRatio,
  };
};

type TextChunk = {
  index: number;
  start: number;
  end: number;
  text: string;
};

const buildTextChunks = (input: string, size: number, overlap: number): TextChunk[] => {
  if (!input) {
    return [];
  }

  const chunkSize = Math.max(1000, size);
  const chunkOverlap = Math.min(Math.max(0, overlap), chunkSize - 1);
  const chunks: TextChunk[] = [];
  let start = 0;
  let index = 0;

  while (start < input.length) {
    const end = Math.min(input.length, start + chunkSize);
    chunks.push({
      index,
      start,
      end,
      text: input.slice(start, end),
    });

    if (end >= input.length) {
      break;
    }

    start = Math.max(end - chunkOverlap, start + 1);
    index += 1;
  }

  return chunks;
};

const getUsageValue = (value: number | undefined) => (typeof value === 'number' ? value : 0);

const hasQuestionSignal = (input: string) => /[A-Za-z0-9\u3040-\u30ff\u3400-\u9fff]/.test(input);
const questionMarkerRegex =
  /[?？]|\b(which|what|how|why|select|choose|answer|find|solve)\b|問|問題|答え|選べ|求め/i;
const headingLikeRegex =
  /^(name|名前|title|題|章|section|unit|lesson|free|無料|http|www\.|page\s*\d+|\d+\s*\/\s*\d+)$/i;

const instructionOnlyRegex =
  /(次の.*(答え|選|書)|answer|choose|select|write|fill in|instructions?|注意|解答|記入)/i;

const choiceMarkerRegex = /(^|\n|\s)([\(\[]?[A-Da-d][\)\].:：\-]|[ア-エ][\)\].:：\-]?)(?=\s+)/g;
const MIN_STEM_CHARS_FOR_CHOICE_TRIM = 8;

const stripChoiceArtifactsFromPrompt = (prompt: string, choices: string[] | null) => {
  if (!Array.isArray(choices) || choices.length < 2) {
    return prompt.trim();
  }

  const normalized = prompt.trim();
  if (!normalized) {
    return normalized;
  }

  choiceMarkerRegex.lastIndex = 0;
  const markers: number[] = [];
  let match = choiceMarkerRegex.exec(normalized);
  while (match) {
    const prefix = match[1] ?? '';
    const markerIndex = match.index + prefix.length;
    markers.push(markerIndex);
    match = choiceMarkerRegex.exec(normalized);
  }

  choiceMarkerRegex.lastIndex = 0;

  if (markers.length < 2) {
    return normalized;
  }

  const firstMarker = markers[0] ?? -1;
  if (firstMarker <= 0) {
    return normalized;
  }

  const candidate = normalized.slice(0, firstMarker).trim();
  if (candidate.length < MIN_STEM_CHARS_FOR_CHOICE_TRIM) {
    return normalized;
  }

  return candidate;
};

const normalizePromptForDedupe = (prompt: string) =>
  prompt
    .toLowerCase()
    .replace(/^\s*(?:q\s*)?(?:問|問題)?\s*[0-9０-９]+[\).:：\-\s]*/i, '')
    .replace(/^\s*[\(\[]?[a-z0-9][\)\].:：\-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

const hasQuestionMarker = (prompt: string) => questionMarkerRegex.test(prompt);

const scoreParsedQuestionRichness = (question: ParsedQuestion) => {
  let score = (question.prompt?.trim().length ?? 0) * 2;
  if (Array.isArray(question.choices) && question.choices.length > 0) {
    score += 200 + question.choices.length * 10;
  }
  if (question.correctAnswer && typeof question.correctAnswer === 'object') {
    if (question.correctAnswer.label || question.correctAnswer.text) {
      score += 120;
    }
  }
  if (typeof question.points === 'number') {
    score += 20;
  }
  return score;
};

const isLowSignalQuestion = (question: ParsedQuestion) => {
  const prompt = question.prompt?.trim() ?? '';
  if (!prompt) {
    return true;
  }

  if (prompt.length < MIN_PROMPT_CHARS) {
    return true;
  }

  if (!hasQuestionSignal(prompt)) {
    return true;
  }

  const compact = prompt.replace(/\s+/g, ' ').trim();
  const hasChoices = Array.isArray(question.choices) && question.choices.length >= 2;
  const hasAnswer =
    Boolean(question.correctAnswer && typeof question.correctAnswer === 'object') &&
    Boolean(question.correctAnswer?.label || question.correctAnswer?.text);
  const markedAsQuestion = hasQuestionMarker(compact);

  if (headingLikeRegex.test(compact) && !markedAsQuestion && !hasChoices && !hasAnswer) {
    return true;
  }

  if (instructionOnlyRegex.test(compact) && !markedAsQuestion && !hasChoices && !hasAnswer) {
    return true;
  }

  if (!markedAsQuestion && !hasChoices && !hasAnswer && compact.length < 24) {
    return true;
  }

  return false;
};

const hasChoices = (question: ParsedQuestion) =>
  Array.isArray(question.choices) && question.choices.length > 0;

const hasCorrectAnswer = (question: ParsedQuestion) => {
  if (!question.correctAnswer || typeof question.correctAnswer !== 'object') {
    return false;
  }

  return Boolean(question.correctAnswer.label || question.correctAnswer.text);
};

const shouldMergeQuestionFragments = (current: ParsedQuestion, next: ParsedQuestion) => {
  if (hasChoices(current) || hasChoices(next)) {
    return false;
  }

  if (hasCorrectAnswer(current) || hasCorrectAnswer(next)) {
    return false;
  }

  const currentPrompt = current.prompt.trim();
  const nextPrompt = next.prompt.trim();

  if (!currentPrompt || !nextPrompt) {
    return false;
  }

  if (currentPrompt.length > 80 || nextPrompt.length > 80) {
    return false;
  }

  const currentLooksIncomplete =
    !/[.!?。！？]$/.test(currentPrompt) || /[:：\-（(]$/.test(currentPrompt);
  const nextLooksContinuation =
    /^[a-z0-9\-\),.:;\]]/.test(nextPrompt) ||
    /^(and|or|with|for|について|または|および)/i.test(nextPrompt);

  return currentLooksIncomplete && nextLooksContinuation;
};

const mergeQuestionPair = (current: ParsedQuestion, next: ParsedQuestion): ParsedQuestion => ({
  ...current,
  prompt: `${current.prompt.trim()} ${next.prompt.trim()}`.replace(/\s+/g, ' ').trim(),
  type: current.type === 'written' ? (next.type ?? current.type) : current.type,
  choices: current.choices ?? next.choices,
  correctAnswer: current.correctAnswer ?? next.correctAnswer,
  points: current.points ?? next.points,
  orderIndex: current.orderIndex ?? next.orderIndex,
});

const buildPromptShingles = (prompt: string) => {
  const normalized = normalizePromptForDedupe(prompt).replace(/\s+/g, '');
  if (!normalized) {
    return new Set<string>();
  }

  if (normalized.length <= 3) {
    return new Set([normalized]);
  }

  const shingles = new Set<string>();
  for (let i = 0; i <= normalized.length - 3; i += 1) {
    shingles.add(normalized.slice(i, i + 3));
  }
  return shingles;
};

const jaccardSimilarity = (left: Set<string>, right: Set<string>) => {
  if (left.size === 0 || right.size === 0) {
    return 0;
  }

  let intersection = 0;
  for (const value of left) {
    if (right.has(value)) {
      intersection += 1;
    }
  }

  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
};

const dedupeParsedQuestions = (items: ParsedQuestion[]) => {
  const exact = new Map<string, { question: ParsedQuestion; score: number; index: number }>();

  items.forEach((question, index) => {
    const key = normalizePromptForDedupe(question.prompt ?? '');
    if (!key) {
      return;
    }

    const score = scoreParsedQuestionRichness(question);
    const existing = exact.get(key);
    if (!existing || score > existing.score) {
      exact.set(key, { question, score, index: existing?.index ?? index });
    }
  });

  const exactDeduped = [...exact.values()]
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.question);
  const dedupeExactDroppedCount = items.length - exactDeduped.length;

  const fuzzy: Array<{ question: ParsedQuestion; score: number; shingles: Set<string> }> = [];
  let dedupeFuzzyDroppedCount = 0;

  for (const question of exactDeduped) {
    const candidate = {
      question,
      score: scoreParsedQuestionRichness(question),
      shingles: buildPromptShingles(question.prompt ?? ''),
    };

    let duplicateIndex = -1;
    for (let i = 0; i < fuzzy.length; i += 1) {
      const similarity = jaccardSimilarity(
        candidate.shingles,
        fuzzy[i]?.shingles ?? new Set<string>(),
      );
      if (similarity >= 0.9) {
        duplicateIndex = i;
        break;
      }
    }

    if (duplicateIndex === -1) {
      fuzzy.push(candidate);
      continue;
    }

    dedupeFuzzyDroppedCount += 1;
    if (candidate.score > (fuzzy[duplicateIndex]?.score ?? 0)) {
      fuzzy[duplicateIndex] = candidate;
    }
  }

  return {
    questions: fuzzy.map((entry, index) => ({
      ...entry.question,
      orderIndex: index + 1,
    })),
    dedupeExactDroppedCount,
    dedupeFuzzyDroppedCount,
  };
};

const stabilizeParsedQuestions = (items: ParsedQuestion[]) => {
  const preFilterCount = items.length;
  const filtered = items.filter((item) => !isLowSignalQuestion(item));
  const merged: ParsedQuestion[] = [];
  let mergedFragmentCount = 0;

  for (const item of filtered) {
    const previous = merged.length > 0 ? merged[merged.length - 1] : undefined;
    if (previous && shouldMergeQuestionFragments(previous, item)) {
      merged[merged.length - 1] = mergeQuestionPair(previous, item);
      mergedFragmentCount += 1;
      continue;
    }

    merged.push(item);
  }

  return {
    questions: merged,
    preFilterCount,
    postFilterCount: merged.length,
    questionnessDroppedCount: preFilterCount - filtered.length,
    mergedFragmentCount,
  };
};

const isSuspiciousQuestionCount = (questionCount: number, rawTextLength: number) => {
  const threshold = Math.max(
    MIN_QUESTION_COUNT_GUARD,
    Math.floor(rawTextLength / QUESTION_COUNT_GUARD_DIVISOR),
  );
  return {
    suspicious: questionCount > threshold,
    threshold,
  };
};

const scoreQuestionRichness = (question: NormalizedQuestion) => {
  let score = question.prompt.length;

  if (Array.isArray(question.choices) && question.choices.length > 0) {
    score += 200;
  }

  if (question.correctAnswer.label || question.correctAnswer.text) {
    score += 100;
  }

  if (typeof question.points === 'number') {
    score += 20;
  }

  return score;
};

const mergeChunkResults = (items: ParsedQuestion[]) => {
  const normalized = normalizeQuestions(items);
  const deduped = new Map<
    string,
    { item: NormalizedQuestion; score: number; firstIndex: number }
  >();

  normalized.forEach((item, index) => {
    const fingerprint = createHash('sha256')
      .update(item.prompt.replace(/\s+/g, ' ').trim().toLowerCase())
      .digest('hex');
    const score = scoreQuestionRichness(item);
    const existing = deduped.get(fingerprint);

    if (!existing) {
      deduped.set(fingerprint, { item, score, firstIndex: index });
      return;
    }

    if (score > existing.score) {
      deduped.set(fingerprint, { item, score, firstIndex: existing.firstIndex });
    }
  });

  const merged = [...deduped.values()]
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map((entry, index) => ({
      ...entry.item,
      orderIndex: index + 1,
    }));

  return {
    questions: merged as ParsedQuestion[],
    dedupedCount: normalized.length - merged.length,
    finalCount: merged.length,
  };
};

const parseTextChunksDetailed = async (input: {
  chunks: TextChunk[];
  concurrency: number;
  signal?: AbortSignal;
}) => {
  const durations = Array.from({ length: input.chunks.length }, () => 0);
  const chunkResults = Array.from({ length: input.chunks.length }, () => [] as ParsedQuestion[]);
  const errors: string[] = [];
  let usageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };

  const workerCount = Math.max(1, Math.min(input.concurrency, input.chunks.length));
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < input.chunks.length) {
      input.signal?.throwIfAborted();
      const current = cursor;
      cursor += 1;
      const chunk = input.chunks[current];
      if (!chunk) {
        continue;
      }

      const chunkStart = performance.now();
      try {
        const response = await parseQuestionsWithLlmDetailed({
          text: chunk.text,
          signal: input.signal,
        });
        durations[current] = Math.round(performance.now() - chunkStart);
        chunkResults[current] = response.questions;
        usageTotals = {
          inputTokens: usageTotals.inputTokens + getUsageValue(response.usage?.inputTokens),
          outputTokens: usageTotals.outputTokens + getUsageValue(response.usage?.outputTokens),
          totalTokens: usageTotals.totalTokens + getUsageValue(response.usage?.totalTokens),
        };
      } catch (error) {
        durations[current] = Math.round(performance.now() - chunkStart);
        errors.push(error instanceof Error ? error.message : 'chunk parse error');
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (
    usageTotals.inputTokens === 0 &&
    usageTotals.outputTokens === 0 &&
    usageTotals.totalTokens === 0
  ) {
    usageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
  }

  return {
    questions: chunkResults.flat(),
    usageTotals,
    durations,
    errors,
    workerCount,
  };
};

const answerKeyHeaderRegex = /^\s*(answers?|answer key|解答|答え)\b/i;
const answerLineRegex = /^\s*(\d{1,3})[\).:-]?\s*([A-Za-z]|true|false|[0-9]+)\s*$/i;

const sanitizeText = (input: string) =>
  input
    .replace(/\t+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

const normalizeMetadataValue = (value: string | null | undefined) => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const normalizeAssessmentMeta = (meta: AssessmentMeta | null | undefined) => {
  if (!meta) {
    return null;
  }

  return {
    title: normalizeMetadataValue(meta.title),
    subject: normalizeMetadataValue(meta.subject),
    grade: normalizeMetadataValue(meta.grade),
  };
};

const mergeAssessmentMeta = (
  primary: AssessmentMeta | null | undefined,
  fallback: AssessmentMeta | null | undefined,
): AssessmentMeta | null => {
  const normalizedPrimary = normalizeAssessmentMeta(primary);
  const normalizedFallback = normalizeAssessmentMeta(fallback);

  if (!normalizedPrimary && !normalizedFallback) {
    return null;
  }

  return {
    title: normalizedPrimary?.title ?? normalizedFallback?.title ?? null,
    subject: normalizedPrimary?.subject ?? normalizedFallback?.subject ?? null,
    grade: normalizedPrimary?.grade ?? normalizedFallback?.grade ?? null,
  };
};

const inferAssessmentMetaFromRawText = (rawText: string): AssessmentMeta | null => {
  const normalizedText = rawText.replace(/\r/g, '');

  const titleMatch = normalizedText.match(/【\s*([^】]{2,120})\s*】/);
  const subjectMatch = normalizedText.match(
    /(理科|社会|数学|国語|英語|science|social studies|math(?:ematics)?|japanese|english)/i,
  );
  const gradeMatch = normalizedText.match(/(\d{1,2})\s*(?:年|grade|年生)|(?:grade)\s*(\d{1,2})/i);

  const normalizedSubject = subjectMatch?.[1]?.trim() ?? null;

  const gradeValue = gradeMatch?.[1] ?? gradeMatch?.[2] ?? null;

  return normalizeAssessmentMeta({
    title: titleMatch?.[1]?.trim() ?? null,
    subject: normalizedSubject,
    grade: gradeValue,
  });
};

const questionStartRegex = /^\s*(問\s*[0-9０-９]+|問\s*題|問題\s*[0-9０-９]+)/;
const instructionLineRegex = /注意|合図|解答|記入|ページ|調査\s*問題/;

const shouldSkipBoilerplateLine = (line: string) => {
  if (!line) {
    return true;
  }

  if (line.startsWith('※')) {
    return true;
  }

  if (bracketOnlyLineRegex.test(line)) {
    return !/(問題|問\s*[0-9０-９]|question)/i.test(line);
  }

  if (japaneseSectionTitleRegex.test(line)) {
    return !/(問題|問\s*[0-9０-９]|question)/i.test(line);
  }

  return false;
};

const trimToFirstQuestion = (input: string) => {
  const lines = input.split(/\r?\n/);
  const startIndex = lines.findIndex(
    (line) => questionStartRegex.test(line) && !instructionLineRegex.test(line),
  );

  if (startIndex === -1) {
    return input;
  }

  return lines.slice(startIndex).join('\n');
};

const cleanQuestionText = (input: string) => {
  const lines = input.split(/\r?\n/);
  const cleaned = lines.filter((line) => {
    const trimmed = line.trim();
    if (shouldSkipBoilerplateLine(trimmed)) return false;
    if (instructionLineRegex.test(trimmed)) {
      return false;
    }
    if (pageMarkerRegex.test(trimmed) || pageFractionRegex.test(trimmed)) {
      return false;
    }
    if (/^[^A-Za-z0-9\u3040-\u30ff\u3400-\u9fff]+$/.test(trimmed)) {
      return false;
    }
    return true;
  });

  return cleaned.join('\n');
};

export const buildGenerationPrompt = (input: {
  style: 'rewrite' | 'similar';
  targetCorrectRate: number;
  assessment: {
    title: string;
    description: string | null;
    assessmentCategory: string | null;
    customCategoryLabel: string | null;
    subject: string | null;
    grade: string | null;
  };
  question: {
    type: string;
    prompt: string;
    choices: string[] | null;
    correctAnswer: { label: string | null; text: string | null };
    points: number | null;
  };
}) => {
  const categoryLabel = input.assessment.customCategoryLabel
    ? `${input.assessment.assessmentCategory ?? 'uncategorized'} (${input.assessment.customCategoryLabel})`
    : (input.assessment.assessmentCategory ?? 'uncategorized');

  return [
    'You are an expert teacher.',
    '',
    input.style === 'similar'
      ? `Create a similar but distinct variant of the question so a typical Grade ${input.assessment.grade ?? 'unspecified'} student in ${input.assessment.subject ?? 'unspecified'} answers correctly about ${input.targetCorrectRate}% of the time.`
      : `Rewrite the question so a typical Grade ${input.assessment.grade ?? 'unspecified'} student in ${input.assessment.subject ?? 'unspecified'} answers correctly about ${input.targetCorrectRate}% of the time.`,
    'Keep the same question type and number of choices. Keep points the same.',
    'Avoid ambiguity. Ensure exactly one correct answer.',
    '',
    'Assessment context:',
    `- Title: ${input.assessment.title}`,
    `- Description: ${input.assessment.description ?? ''}`,
    `- Category: ${categoryLabel}`,
    '',
    'Original question:',
    `- Type: ${input.question.type}`,
    `- Prompt: ${input.question.prompt}`,
    `- Choices: ${JSON.stringify(input.question.choices)}`,
    `- Correct answer: ${JSON.stringify(input.question.correctAnswer)}`,
    `- Points: ${input.question.points ?? 'null'}`,
    '',
    'Return JSON matching schema: {"questions": [{"type":"...","prompt":"...","choices":null|[],"correctAnswer":{"label":null,"text":null},"points":null,"orderIndex":1}]}',
  ].join('\n');
};

const extractAnswerKey = (rawText: string) => {
  const lines = rawText.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => answerKeyHeaderRegex.test(line));

  if (headerIndex === -1) {
    return { questionText: rawText, answerMap: new Map<number, string>(), found: false };
  }

  const questionLines = lines.slice(0, headerIndex);
  const answerLines = lines.slice(headerIndex + 1);
  const answerMap = new Map<number, string>();

  for (const line of answerLines) {
    const match = line.match(answerLineRegex);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const index = Number(match[1]);
      if (!Number.isNaN(index)) {
        answerMap.set(index, match[2]);
      }
    }
  }

  return {
    questionText: questionLines.join('\n').trim(),
    answerMap,
    found: answerMap.size > 0,
  };
};

export const parseDocument = async (input: {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  signal?: AbortSignal;
}) => {
  const signal = input.signal ?? AbortSignal.timeout(240_000);
  signal.throwIfAborted();
  const startedAt = performance.now();
  const extracted = await parseAssetText(input);
  signal.throwIfAborted();
  const rawText = extracted.text.trim();
  const { questionText, answerMap } = extractAnswerKey(rawText);
  const text = sanitizeText(cleanQuestionText(trimToFirstQuestion(questionText)));
  let result: Awaited<ReturnType<typeof parseQuestionsWithLlmDetailed>> | undefined;
  let textError: unknown;
  let llmPath: 'text' | 'file' = 'text';
  if (
    text.length >= MIN_TEXT_ATTEMPT_CHARS &&
    scoreTextSignalRatio(text) >= MIN_TEXT_SIGNAL_RATIO
  ) {
    try {
      if (processingEnv.llmMode === 'chunk') {
        const chunks = buildTextChunks(
          text,
          processingEnv.llmChunkSize ?? 10000,
          TEXT_CHUNK_OVERLAP_CHARS,
        );
        if (chunks.length > 1) {
          const parsed = await parseTextChunksDetailed({ chunks, concurrency: 2, signal });
          if (parsed.errors.length) throw new Error(parsed.errors[0]);
          result = { questions: mergeChunkResults(parsed.questions).questions };
        } else result = await parseQuestionsWithLlmDetailed({ text, signal });
      } else result = await parseQuestionsWithLlmDetailed({ text, signal });
      const stabilized = dedupeParsedQuestions(
        stabilizeParsedQuestions(result.questions).questions,
      ).questions;
      if (
        !evaluateParseConfidence(stabilized).pass ||
        isSuspiciousQuestionCount(stabilized.length, text.length).suspicious
      ) {
        result = undefined;
      } else result = { ...result, questions: stabilized };
    } catch (error) {
      textError = error;
    }
  }
  if (!result) {
    signal.throwIfAborted();
    if (processingEnv.llmProvider === 'anthropic') {
      if (textError) throw textError;
      if (!text)
        throw new Error('This document has no readable text. Use a text-based PDF or DOCX.');
      result = await parseQuestionsWithLlmDetailed({ text, signal });
    } else {
      llmPath = 'file';
      result = await parseQuestionsWithLlmFileDetailed({
        signal,
        fileBuffer: input.buffer,
        fileName: input.fileName,
        mimeType: input.mimeType,
      });
    }
  }
  const questions = normalizeQuestions(result.questions)
    .map((question, index) => ({
      ...question,
      correctAnswer:
        answerMap.has(index + 1) &&
        (question.type === 'multiple_choice' || question.type === 'true_false')
          ? { label: answerMap.get(index + 1)!, text: null }
          : question.correctAnswer,
    }))
    .filter((question) => questionPayloadSchema.safeParse(question).success);
  if (!questions.length) throw new Error('No questions were found. Try a different document.');
  return {
    questions,
    assessmentMeta: mergeAssessmentMeta(
      result.assessmentMeta,
      inferAssessmentMetaFromRawText(rawText),
    ),
    diagnostics: {
      parser: extracted.parser,
      elapsedMs: Math.round(performance.now() - startedAt),
      llmPath,
    },
  };
};
