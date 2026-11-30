import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

void test('extracts the bundled PDF, normalizes AI questions, and honors cancellation', async () => {
  process.env.OPENAI_API_KEY = 'test-key';
  process.env.LLM_PROVIDER = 'openai';
  const { parseDocument } = await import('./document.js');
  const buffer = await readFile(
    new URL('../../../../web/public/samples/clase-demo-worksheet.pdf', import.meta.url),
  );
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    calls += 1;
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(typeof init?.body, 'string');
    return new Response(
      JSON.stringify({
        output_text: JSON.stringify({
          assessmentMeta: { title: 'Water cycle', subject: 'Science', grade: '5' },
          questions: [
            {
              type: 'written',
              prompt: 'Explain evaporation and condensation.',
              choices: null,
              correctAnswer: { label: null, text: 'Water changes state.' },
              points: 5,
              orderIndex: 7,
            },
          ],
        }),
      }),
      { status: 200 },
    );
  };
  try {
    const result = await parseDocument({
      buffer,
      mimeType: 'application/pdf',
      fileName: 'sample.pdf',
    });
    assert.equal(result.questions.length, 1);
    assert.equal(result.questions[0]?.orderIndex, 1);
    assert.equal(result.assessmentMeta?.title, 'Water cycle');
    assert.equal(result.diagnostics.parser, 'pdf');
    assert.ok(calls > 0);
    const before = calls;
    await assert.rejects(
      parseDocument({
        buffer,
        mimeType: 'application/pdf',
        fileName: 'sample.pdf',
        signal: AbortSignal.abort(),
      }),
    );
    assert.equal(calls, before);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
