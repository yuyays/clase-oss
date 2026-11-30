import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const question = {
  type: 'written',
  prompt: 'Explain the water cycle.',
  choices: null,
  correctAnswer: { label: null, text: null },
  points: 5,
  orderIndex: 1,
};
const tinyPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a50sAAAAASUVORK5CYII=';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('app:locale', JSON.stringify('en')));
});

test('upload, local autosave, image backup/open, and print work without assessment endpoints', async ({
  page,
}, info) => {
  const legacyRequests: string[] = [];
  page.on('request', (request) => {
    if (
      /^\/(assessments|assessment-versions|questions|question-generation-jobs)(\/|$)/.test(
        new URL(request.url()).pathname,
      )
    )
      legacyRequests.push(request.url());
  });
  await page.route('**/process-document', (route) =>
    route.fulfill({
      json: {
        questions: [question],
        assessmentMeta: { title: 'Science worksheet', subject: 'Science', grade: '5' },
        diagnostics: { parser: 'pdf', elapsedMs: 1, llmPath: 'text' },
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Projects in this browser' })).toBeVisible();
  await page.locator('#file-upload').setInputFiles({
    name: 'worksheet.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-test'),
  });
  await page.getByRole('button', { name: 'Upload and parse', exact: true }).click();
  await expect(page).toHaveURL(/\/editor\//);
  await expect(page.locator('#question-prompt')).toHaveValue(question.prompt);
  await page.locator('#question-prompt').fill('Explain evaporation and condensation.');
  await page.locator('#question-image').setInputFiles({
    name: 'diagram.png',
    mimeType: 'image/png',
    buffer: Buffer.from(tinyPng, 'base64'),
  });
  await expect(page.getByRole('button', { name: 'Download project', exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.locator('#question-prompt')).toHaveValue(
    'Explain evaporation and condensation.',
  );
  await expect(page.locator('img[alt="Question image 1"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath('editor-desktop.png'), fullPage: true });
  await page.evaluate(() => {
    const id = location.pathname.split('/').pop();
    localStorage.setItem(
      `print-settings-${id}`,
      JSON.stringify({
        className: 'Class 5B',
        date: '2026-10-23',
        nameLabel: 'Name',
        showPoints: true,
        paperStyle: 'white',
      }),
    );
  });
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download project', exact: true }).click();
  const download = await downloaded;
  const backup = info.outputPath('backup.clase.json');
  await download.saveAs(backup);
  const bundle = JSON.parse(await readFile(backup, 'utf8'));
  expect(bundle.source.name).toBe('worksheet.pdf');
  expect(Buffer.from(bundle.source.data, 'base64').toString()).toBe('%PDF-test');
  expect(bundle.questions[0].image.data).toBe(tinyPng);
  expect(bundle.printSettings.className).toBe('Class 5B');
  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page).toHaveURL(/\/print-editor\//);
  await expect(
    page.getByText('Explain evaporation and condensation.', { exact: true }).first(),
  ).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  const pdf = await page.pdf({ path: info.outputPath('worksheet.pdf'), format: 'A4' });
  expect(pdf.length).toBeGreaterThan(1000);
  await page.emulateMedia({ media: 'screen' });
  // A new context has no site data, so restore must carry the image and original file itself.
  const context = await page.context().browser()!.newContext();
  const restored = await context.newPage();
  await restored.addInitScript(() => localStorage.setItem('app:locale', JSON.stringify('en')));
  await restored.goto('http://127.0.0.1:4173/');
  await restored.getByLabel('Clase project file', { exact: true }).setInputFiles(backup);
  await expect(restored).toHaveURL(/\/editor\//);
  await expect(restored.locator('#question-prompt')).toHaveValue(
    'Explain evaporation and condensation.',
  );
  await expect(restored.locator('img[alt="Question image 1"]')).toBeVisible();
  await restored.getByRole('button', { name: 'Print', exact: true }).click();
  await restored.getByRole('button', { name: 'Print settings', exact: true }).click();
  await expect(restored.locator('input[value="Class 5B"]')).toHaveValue('Class 5B');
  await restored.goBack();
  await restored.setViewportSize({ width: 390, height: 844 });
  await restored.getByRole('button', { name: 'Editor', exact: true }).click();
  await expect(restored.locator('#question-prompt:visible')).toBeVisible();
  await restored.screenshot({ path: info.outputPath('editor-mobile.png'), fullPage: true });
  expect(
    await restored.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  await context.close();
  expect(legacyRequests).toEqual([]);
});

test('blank projects can be edited, reloaded, and printed with no backend', async ({ page }) => {
  await page.route('http://localhost:3001/**', (route) => route.abort());
  await page.goto('/');
  await page.getByRole('button', { name: 'Start blank', exact: true }).click();
  await expect(page).toHaveURL(/\/editor\//);
  await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  await page.locator('#question-prompt').fill('What is two plus two?');
  await expect(page.getByRole('button', { name: 'Download project', exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.locator('#question-prompt')).toHaveValue('What is two plus two?');
  await page.goto('/');
  await page.getByRole('link', { name: /Untitled assessment/ }).click();
  await expect(page.locator('#question-prompt')).toHaveValue('What is two plus two?');
});

test('failed extraction can be retried and invalid backups do not create projects', async ({
  page,
}) => {
  await page.route('**/process-document', (route) =>
    route.fulfill({ status: 502, json: { error: 'Provider unavailable. Please retry.' } }),
  );
  await page.goto('/');
  await page.locator('#file-upload').setInputFiles({
    name: 'retry.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-test'),
  });
  await page.getByRole('button', { name: 'Upload and parse', exact: true }).click();
  await expect(
    page.getByText('Provider unavailable. Please retry.', { exact: true }),
  ).toBeVisible();
  await page.unroute('**/process-document');
  await page.route('**/process-document', (route) =>
    route.fulfill({
      json: {
        questions: [question],
        assessmentMeta: null,
        diagnostics: { parser: 'pdf', elapsedMs: 1, llmPath: 'text' },
      },
    }),
  );
  await page.getByRole('button', { name: 'Upload and parse', exact: true }).click();
  await expect(page.locator('#question-prompt')).toHaveValue(question.prompt);
  await page.goto('/');
  await expect(page.locator('a[href^="/editor/"]')).toHaveCount(1);
  const count = await page.locator('a[href^="/editor/"]').count();
  await page.getByLabel('Clase project file', { exact: true }).setInputFiles({
    name: 'bad.clase.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"format":"clase-project","version":99}'),
  });
  await expect(page.getByRole('alert')).toContainText('Could not open this project');
  expect(await page.locator('a[href^="/editor/"]').count()).toBe(count);
});

test('question generation sends the saved question and persists the returned variant locally', async ({
  page,
}) => {
  await page.route('**/process-document', (route) =>
    route.fulfill({
      json: {
        questions: [question],
        assessmentMeta: null,
        diagnostics: { parser: 'pdf', elapsedMs: 1, llmPath: 'text' },
      },
    }),
  );
  let generations = 0;
  await page.route('**/generate-question', (route) => {
    const body = route.request().postDataJSON();
    expect(body.question.prompt).toBe('Explain the water cycle with examples.');
    expect(body.style).toBe('similar');
    generations += 1;
    return route.fulfill({
      json: { question: { ...question, prompt: 'Describe how rain forms.' } },
    });
  });
  await page.goto('/');
  await page.locator('#file-upload').setInputFiles({
    name: 'science.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-test'),
  });
  await page.getByRole('button', { name: 'Upload and parse', exact: true }).click();
  await expect(page.locator('#question-prompt')).toHaveValue(question.prompt);
  await page.locator('#question-prompt').fill('Explain the water cycle with examples.');
  await page
    .getByRole('button', { name: 'Generate Similar (Replace current)', exact: true })
    .click();
  await expect(page.locator('#question-prompt')).toHaveValue('Describe how rain forms.');
  await page.reload();
  await expect(page.locator('#question-prompt')).toHaveValue('Describe how rain forms.');
  expect(generations).toBe(1);
});

test('restoring a project without print preferences keeps the default name field and answer lines', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Clase project file', { exact: true }).setInputFiles({
    name: 'defaults.clase.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        format: 'clase-project',
        version: 1,
        assessment: { title: 'Default print settings' },
        questions: [question],
        printSettings: {},
        questionSettings: [{}],
      }),
    ),
  });
  await expect(page.locator('#question-prompt')).toHaveValue(question.prompt);
  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.locator('.print-meta-grid').getByText('Name', { exact: true })).toBeVisible();
  await expect(page.locator('.answer-line')).toHaveCount(6);
});
