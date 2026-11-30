import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { assessmentPayloadSchema, questionPayloadSchema } from '@clase/shared';
import { hasValidUploadSignature, upload } from '../lib/upload.js';
import { buildGenerationPrompt, parseDocument } from '../processing/document.js';
import { generateQuestionWithLlmDetailed } from '../processing/llm/index.js';

const generationSchema = z.object({
  assessment: assessmentPayloadSchema,
  question: questionPayloadSchema,
  targetCorrectRate: z.number().int().min(0).max(100),
  style: z.enum(['rewrite', 'similar']),
});

// No documents or job records outlive a request. Limits are per API instance.
export const createProcessingRouter = (
  dependencies = { parseDocument, generateQuestionWithLlmDetailed },
) => {
  const router = Router();
  let activeRequests = 0;
  const attempts = new Map<string, { count: number; resetAt: number }>();
  router.use((_req, res, next) => {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.resetAt <= now) attempts.delete(key);
    const key = _req.ip ?? 'unknown';
    const entry = attempts.get(key) ?? { count: 0, resetAt: now + 60_000 };
    if (activeRequests >= 2 || entry.count >= 20 || (!attempts.has(key) && attempts.size >= 1000)) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({ error: 'Processing is busy. Please try again in a minute.' });
      return;
    }
    entry.count += 1;
    attempts.set(key, entry);
    // Reserve capacity before buffering multipart bytes, not just before the AI call.
    activeRequests += 1;
    let released = false;
    const release = () => {
      if (!released) {
        activeRequests -= 1;
        released = true;
      }
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  });

  const requestSignal = (req: Request, res: Response) => {
    const controller = new AbortController();
    req.once('aborted', () => controller.abort());
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    return AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]);
  };

  router.post('/process-document', upload.single('file'), async (req, res) => {
    if (!req.file || !hasValidUploadSignature(req.file)) {
      res.status(400).json({ error: 'Choose a valid PDF or DOCX file (up to 20 MB).' });
      return;
    }
    res.json(
      await dependencies.parseDocument({
        signal: requestSignal(req, res),
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        fileName: req.file.originalname,
      }),
    );
  });

  router.post('/generate-question', async (req, res) => {
    const parsed = generationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid question or assessment details.' });
      return;
    }
    const { assessment, question, style, targetCorrectRate } = parsed.data;
    const result = await dependencies.generateQuestionWithLlmDetailed({
      signal: requestSignal(req, res),
      prompt: buildGenerationPrompt({
        assessment: {
          description: null,
          assessmentCategory: null,
          customCategoryLabel: null,
          subject: null,
          grade: null,
          ...assessment,
        },
        question: { ...question, points: question.points ?? null },
        style,
        targetCorrectRate,
      }),
    });
    const generated = result.questions[0];
    if (
      !generated ||
      generated.type !== question.type ||
      (generated.choices?.length ?? 0) !== (question.choices?.length ?? 0)
    ) {
      res.status(502).json({ error: 'The generated question did not match. Please try again.' });
      return;
    }
    const next = questionPayloadSchema.parse({
      ...question,
      prompt: generated.prompt,
      choices: generated.choices ?? null,
      correctAnswer: generated.correctAnswer ?? { label: null, text: null },
    });
    res.json({ question: next });
  });
  return router;
};

export const processingRouter = createProcessingRouter();
