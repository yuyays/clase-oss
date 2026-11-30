import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';

import { createProcessingRouter } from './processing.js';

const question = {
  type: 'written' as const,
  prompt: 'Explain the water cycle.',
  choices: null,
  correctAnswer: { label: null, text: null },
  points: 5,
  orderIndex: 1,
};

void test('processes a document directly, rejects invalid uploads, and generates without database credentials', async () => {
  const calls: string[] = [];
  const app = express();
  app.use(express.json());
  app.use(
    createProcessingRouter({
      parseDocument: async (input) => {
        calls.push(input.fileName);
        assert.equal(input.buffer.toString(), '%PDF-fixture');
        return {
          questions: [question],
          assessmentMeta: null,
          diagnostics: { parser: 'pdf', elapsedMs: 1, llmPath: 'text' },
        };
      },
      generateQuestionWithLlmDetailed: async (input) => {
        assert.match(input.prompt, /water cycle/);
        return { questions: [{ ...question, prompt: 'Describe evaporation.' }] };
      },
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const form = new FormData();
    form.append('file', new Blob(['%PDF-fixture'], { type: 'application/pdf' }), 'sample.pdf');
    const response = await fetch(`${base}/process-document`, { method: 'POST', body: form });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).questions, [question]);
    assert.deepEqual(calls, ['sample.pdf']);

    const invalid = new FormData();
    invalid.append('file', new Blob(['not a PDF'], { type: 'application/pdf' }), 'fake.pdf');
    assert.equal(
      (await fetch(`${base}/process-document`, { method: 'POST', body: invalid })).status,
      400,
    );
    assert.equal(calls.length, 1);
    const generated = await fetch(`${base}/generate-question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assessment: { title: 'Science' },
        question,
        targetCorrectRate: 60,
        style: 'similar',
      }),
    });
    assert.equal(generated.status, 200);
    assert.equal((await generated.json()).question.prompt, 'Describe evaporation.');
    assert.equal(
      (
        await fetch(`${base}/generate-question`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      400,
    );
    assert.equal((await fetch(`${base}/assessments`)).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

void test('limits concurrent AI requests and releases capacity after a failure', async () => {
  const releases: Array<() => void> = [];
  let calls = 0;
  const app = express();
  app.use(
    createProcessingRouter({
      parseDocument: async () => {
        calls += 1;
        await new Promise<void>((resolve) => releases.push(resolve));
        throw new Error('test provider failure');
      },
      generateQuestionWithLlmDetailed: async () => ({ questions: [] }),
    }),
  );
  app.use(
    (_error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(502).end();
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = () => {
    const form = new FormData();
    form.append('file', new Blob(['%PDF-fixture'], { type: 'application/pdf' }), 'sample.pdf');
    return fetch(`${base}/process-document`, { method: 'POST', body: form });
  };
  const first = request();
  const second = request();
  try {
    const deadline = Date.now() + 2000;
    while (calls < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls, 2);
    assert.equal((await request()).status, 429);
    releases.forEach((release) => release());
    assert.equal((await first).status, 502);
    assert.equal((await second).status, 502);
    const next = request();
    while (calls < 3 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls, 3);
    releases[2]!();
    assert.equal((await next).status, 502);
  } finally {
    releases.forEach((release) => release());
    await Promise.allSettled([first, second]);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
