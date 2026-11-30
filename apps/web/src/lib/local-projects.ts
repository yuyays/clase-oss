import { z } from 'zod';
import { assessmentPayloadSchema, questionPayloadSchema } from '@clase/shared';

import type {
  Assessment,
  AssessmentPayload,
  AssessmentVersion,
  ParsingStatus,
  Question,
} from './assessment-api';
import { apiFetch } from './api-client';
import { readQuestionImage, storeQuestionImage } from './browser-question-images';

export type LocalProject = {
  id: string;
  assessment: Assessment;
  version: AssessmentVersion;
  questions: Question[];
  parsing: ParsingStatus;
  sourceFile?: File;
};

const openProjects = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('clase-projects', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('projects', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(new Error('Browser storage is unavailable. Allow site storage and try again.'));
  });

// Keep read/modify/write inside one transaction so updates from another tab cannot be lost.
const accessProjects = async <T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore, done: (value: T) => void) => void,
) => {
  const database = await openProjects();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction('projects', mode);
      let result: T;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () =>
        reject(
          transaction.error ??
            new Error('Could not save this project. Check browser storage space.'),
        );
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('Could not access browser storage.'));
      operation(transaction.objectStore('projects'), (value) => {
        result = value;
      });
    });
  } finally {
    database.close();
  }
};

export const listProjects = () =>
  accessProjects<LocalProject[]>('readonly', (store, done) => {
    const request = store.getAll();
    request.onsuccess = () =>
      done(
        (request.result as LocalProject[]).sort((a, b) =>
          b.assessment.updatedAt.localeCompare(a.assessment.updatedAt),
        ),
      );
  });

export const getProject = async (id: string) => {
  const project = await accessProjects<LocalProject | undefined>('readonly', (store, done) => {
    const request = store.get(id);
    request.onsuccess = () => done(request.result);
  });
  if (!project)
    throw {
      status: 404,
      message:
        'Project not found in this browser. Open a saved project file or upload the document again.',
    };
  return project;
};

export const putProject = (project: LocalProject) =>
  accessProjects<LocalProject>('readwrite', (store, done) => {
    store.put(project);
    done(project);
  });

export const updateProject = (id: string, update: (project: LocalProject) => LocalProject) =>
  accessProjects<LocalProject>('readwrite', (store, done) => {
    const request = store.get(id);
    request.onsuccess = () => {
      if (!request.result) {
        store.transaction.abort();
        return;
      }
      try {
        const project = update(request.result);
        store.put(project);
        done(project);
      } catch {
        store.transaction.abort();
      }
    };
  });

export const createLocalAssessment = async (payload: AssessmentPayload) => {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const version: AssessmentVersion = {
    id: crypto.randomUUID(),
    assessmentId: id,
    versionNumber: 1,
    status: 'draft',
    publishedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const assessment: Assessment = {
    description: null,
    assessmentCategory: null,
    customCategoryLabel: null,
    subject: null,
    grade: null,
    ...payload,
    id,
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    latestDraftVersionId: version.id,
  };
  await putProject({ id, assessment, version, questions: [], parsing: { status: 'not_started' } });
  return assessment;
};

export const updateLocalAssessment = async (id: string, payload: Partial<AssessmentPayload>) =>
  (
    await updateProject(id, (project) => ({
      ...project,
      assessment: { ...project.assessment, ...payload, updatedAt: new Date().toISOString() },
    }))
  ).assessment;

export const replaceLocalQuestions = async (versionId: string, questions: Question[]) => {
  const found = (await listProjects()).find((project) => project.version.id === versionId);
  if (!found) throw new Error('Project not found in this browser.');
  const project = await updateProject(found.id, (project) => ({
    ...project,
    assessment: { ...project.assessment, updatedAt: new Date().toISOString() },
    questions: questions.map((question, index) => ({
      ...question,
      id: question.id ?? crypto.randomUUID(),
      assessmentVersionId: versionId,
      imageUrl: null,
      orderIndex: index + 1,
    })),
  }));
  return { assessmentVersion: project.version, questions: project.questions };
};

type ProcessedDocument = {
  questions: Question[];
  assessmentMeta: { title: string | null; subject: string | null; grade: string | null } | null;
  diagnostics: { parser: string; elapsedMs: number; llmPath: 'text' | 'file' };
};

export const processLocalDocument = async (id: string, file: File) => {
  const formData = new FormData();
  formData.append('file', file);
  // Save the original locally even if processing is interrupted. No running job survives a reload.
  await updateProject(id, (project) => ({
    ...project,
    sourceFile: file,
    parsing: {
      status: 'failed',
      errorMessage: 'Processing was interrupted. Upload the document again to retry.',
    },
  }));
  const result = await apiFetch<ProcessedDocument>('/process-document', {
    method: 'POST',
    body: formData,
  });
  await updateProject(id, (project) => ({
    ...project,
    assessment: {
      ...project.assessment,
      ...Object.fromEntries(
        Object.entries(result.assessmentMeta ?? {}).filter(([, value]) => value),
      ),
      updatedAt: new Date().toISOString(),
    },
    questions: result.questions.map((question, index) => ({
      ...question,
      id: crypto.randomUUID(),
      assessmentVersionId: project.version.id,
      orderIndex: index + 1,
    })),
    parsing: { status: 'success', questionCount: result.questions.length, ...result.diagnostics },
  }));
  return {
    assessmentId: id,
    assetFile: { id: crypto.randomUUID(), filename: file.name },
    parsingJob: { id: crypto.randomUUID(), status: 'success' },
  };
};

const blobSchema = z.object({ type: z.string(), data: z.string().max(40_000_000) });
const draftQuestionSchema = questionPayloadSchema.extend({ prompt: z.string() });
const bundleSchema = z.object({
  format: z.literal('clase-project'),
  version: z.literal(1),
  assessment: assessmentPayloadSchema,
  questions: z.array(draftQuestionSchema.extend({ image: blobSchema.optional() })).max(5000),
  source: blobSchema.extend({ name: z.string() }).optional(),
  printSettings: z.record(z.string(), z.unknown()).optional(),
  questionSettings: z.array(z.record(z.string(), z.unknown())).optional(),
});

const encodeBlob = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192)
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  return { type: blob.type, data: btoa(binary) };
};
const decodeBlob = (encoded: z.infer<typeof blobSchema>) =>
  new Blob([Uint8Array.from(atob(encoded.data), (character) => character.charCodeAt(0))], {
    type: encoded.type,
  });

export const exportProject = async (id: string) => {
  const project = await getProject(id);
  const questions = await Promise.all(
    project.questions.map(async (question) => {
      const payload = draftQuestionSchema.parse({
        type: question.type,
        prompt: question.prompt,
        choices: question.choices,
        correctAnswer: question.correctAnswer,
        points: question.points,
        orderIndex: question.orderIndex,
      });
      const image = question.browserImageKey
        ? await readQuestionImage(question.browserImageKey)
        : null;
      if (question.browserImageKey && !image)
        throw new Error(
          'A question image is missing. Attach it again before downloading the project.',
        );
      return { ...payload, ...(image ? { image: await encodeBlob(image) } : {}) };
    }),
  );
  const { title, description, assessmentCategory, customCategoryLabel, subject, grade } =
    project.assessment;
  const questionSettings = JSON.parse(
    localStorage.getItem(`print-question-settings-${id}`) ?? '{}',
  );
  return new Blob(
    [
      JSON.stringify({
        format: 'clase-project',
        version: 1,
        assessment: { title, description, assessmentCategory, customCategoryLabel, subject, grade },
        questions,
        source: project.sourceFile
          ? { ...(await encodeBlob(project.sourceFile)), name: project.sourceFile.name }
          : undefined,
        printSettings: JSON.parse(localStorage.getItem(`print-settings-${id}`) ?? '{}'),
        questionSettings: project.questions.map(
          (question) => questionSettings[question.id ?? ''] ?? {},
        ),
      }),
    ],
    { type: 'application/json' },
  );
};

export const importProject = async (file: File) => {
  if (file.size > 100 * 1024 * 1024) throw new Error('Project file is too large (maximum 100 MB).');
  const parsed = bundleSchema.safeParse(JSON.parse(await file.text()));
  if (!parsed.success) throw new Error('This is not a supported Clase project file.');
  const bundle = parsed.data;
  // Validate all encoded bytes before creating anything in storage.
  const images = bundle.questions.map((question) => {
    if (!question.image) return null;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(question.image.type))
      throw new Error('Unsupported project image.');
    const blob = decodeBlob(question.image);
    if (blob.size > 5 * 1024 * 1024) throw new Error('Project image is too large.');
    return blob;
  });
  const source = bundle.source
    ? new File([decodeBlob(bundle.source)], bundle.source.name, { type: bundle.source.type })
    : undefined;
  const assessment = await createLocalAssessment(bundle.assessment);
  const project = await getProject(assessment.id);
  const questions: Question[] = [];
  for (let index = 0; index < bundle.questions.length; index += 1) {
    const { image: _image, ...question } = bundle.questions[index]!;
    const image = images[index];
    const stored = image
      ? await storeQuestionImage(new File([image], 'question-image', { type: image.type }))
      : null;
    questions.push({
      ...question,
      points: question.points ?? null,
      id: crypto.randomUUID(),
      assessmentVersionId: project.version.id,
      browserImageKey: stored?.browserImageKey ?? null,
      orderIndex: index + 1,
    });
  }
  await putProject({
    ...project,
    questions,
    sourceFile: source,
    parsing: { status: 'success', questionCount: questions.length },
  });
  localStorage.setItem(
    `print-settings-${assessment.id}`,
    JSON.stringify(bundle.printSettings ?? {}),
  );
  localStorage.setItem(
    `print-question-settings-${assessment.id}`,
    JSON.stringify(
      Object.fromEntries(
        questions.map((question, index) => [question.id, bundle.questionSettings?.[index] ?? {}]),
      ),
    ),
  );
  return assessment;
};
