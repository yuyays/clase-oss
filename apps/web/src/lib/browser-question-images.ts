import { useEffect, useState } from 'react';

import type { Question } from './assessment-api';

const DATABASE_NAME = 'clase-question-images';
const STORE_IMAGES = 'images';
const STORE_MAPPINGS = 'mappings';
const EXPIRES_AT_INDEX = 'expiresAt';
const LIFETIME_MS = Number.MAX_SAFE_INTEGER - Date.now();
const UPDATED_EVENT = 'clase-question-images-updated';
const imageUrlCache = new Map<string, string>();

type StoredImage = { id: string; blob: Blob; expiresAt: number };
type StoredMapping = {
  assessmentId: string;
  questionImages: Record<string, string>;
  expiresAt: number;
};

const openDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      const transaction = request.transaction;
      if (!transaction) return;
      const images = database.objectStoreNames.contains(STORE_IMAGES)
        ? transaction.objectStore(STORE_IMAGES)
        : database.createObjectStore(STORE_IMAGES, { keyPath: 'id' });
      const mappings = database.objectStoreNames.contains(STORE_MAPPINGS)
        ? transaction.objectStore(STORE_MAPPINGS)
        : database.createObjectStore(STORE_MAPPINGS, { keyPath: 'assessmentId' });
      if (!images.indexNames.contains(EXPIRES_AT_INDEX)) {
        images.createIndex(EXPIRES_AT_INDEX, EXPIRES_AT_INDEX);
      }
      if (!mappings.indexNames.contains(EXPIRES_AT_INDEX)) {
        mappings.createIndex(EXPIRES_AT_INDEX, EXPIRES_AT_INDEX);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const requestValue = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const transactionDone = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

const pruneExpired = async (database: IDBDatabase) => {
  const now = Date.now();
  const expiredRange = IDBKeyRange.upperBound(now, true);
  const expiredImages = (await requestValue(
    database
      .transaction(STORE_IMAGES)
      .objectStore(STORE_IMAGES)
      .index(EXPIRES_AT_INDEX)
      .getAllKeys(expiredRange),
  )) as string[];
  const expiredMappings = (await requestValue(
    database
      .transaction(STORE_MAPPINGS)
      .objectStore(STORE_MAPPINGS)
      .index(EXPIRES_AT_INDEX)
      .getAllKeys(expiredRange),
  )) as string[];
  if (expiredImages.length === 0 && expiredMappings.length === 0) return;
  const transaction = database.transaction([STORE_IMAGES, STORE_MAPPINGS], 'readwrite');
  const completed = transactionDone(transaction);
  expiredImages.forEach((imageId) => {
    transaction.objectStore(STORE_IMAGES).delete(imageId);
    const url = imageUrlCache.get(imageId);
    if (url) {
      URL.revokeObjectURL(url);
      imageUrlCache.delete(imageId);
    }
  });
  expiredMappings.forEach((assessmentId) => {
    transaction.objectStore(STORE_MAPPINGS).delete(assessmentId);
  });
  await completed;
};

export const storeQuestionImage = async (file: File) => {
  const database = await openDatabase();
  const id = crypto.randomUUID();
  try {
    await pruneExpired(database);
    const transaction = database.transaction(STORE_IMAGES, 'readwrite');
    const completed = transactionDone(transaction);
    transaction.objectStore(STORE_IMAGES).put({
      id,
      blob: file,
      expiresAt: Date.now() + LIFETIME_MS,
    } satisfies StoredImage);
    await completed;
    const imageUrl = URL.createObjectURL(file);
    imageUrlCache.set(id, imageUrl);
    return { browserImageKey: id, imageUrl };
  } finally {
    database.close();
  }
};

export const saveQuestionImageMapping = async (
  assessmentId: string,
  draftQuestions: Question[],
  savedQuestions: Question[],
) => {
  const questionImages: Record<string, string> = {};
  const orderedDraft = [...draftQuestions].sort((a, b) => a.orderIndex - b.orderIndex);
  const orderedSaved = [...savedQuestions].sort((a, b) => a.orderIndex - b.orderIndex);
  orderedSaved.forEach((question, index) => {
    const imageKey = orderedDraft[index]?.browserImageKey;
    if (question.id && imageKey) questionImages[question.id] = imageKey;
  });

  const database = await openDatabase();
  try {
    await pruneExpired(database);
    const transaction = database.transaction([STORE_IMAGES, STORE_MAPPINGS], 'readwrite');
    const completed = transactionDone(transaction);
    const images = transaction.objectStore(STORE_IMAGES);
    const expiresAt = Date.now() + LIFETIME_MS;
    for (const imageKey of new Set(Object.values(questionImages))) {
      const request = images.get(imageKey);
      request.onsuccess = () => {
        const image = request.result as StoredImage | undefined;
        if (image) images.put({ ...image, expiresAt });
      };
    }
    transaction.objectStore(STORE_MAPPINGS).put({
      assessmentId,
      questionImages,
      expiresAt,
    } satisfies StoredMapping);
    await completed;
    window.dispatchEvent(new CustomEvent(UPDATED_EVENT, { detail: assessmentId }));
  } finally {
    database.close();
  }
};

const loadQuestionImages = async (assessmentId: string, questions: Question[]) => {
  const database = await openDatabase();
  try {
    await pruneExpired(database);
    const mapping = (await requestValue(
      database.transaction(STORE_MAPPINGS).objectStore(STORE_MAPPINGS).get(assessmentId),
    )) as StoredMapping | undefined;

    return await Promise.all(
      questions.map(async (question) => {
        const browserImageKey =
          question.browserImageKey ?? (question.id ? mapping?.questionImages[question.id] : null);
        if (!browserImageKey) return question;
        const stored = (await requestValue(
          database.transaction(STORE_IMAGES).objectStore(STORE_IMAGES).get(browserImageKey),
        )) as StoredImage | undefined;
        if (!stored || stored.expiresAt < Date.now()) return question;
        let imageUrl = imageUrlCache.get(browserImageKey);
        if (!imageUrl) {
          imageUrl = URL.createObjectURL(stored.blob);
          imageUrlCache.set(browserImageKey, imageUrl);
        }
        return { ...question, browserImageKey, imageUrl };
      }),
    );
  } finally {
    database.close();
  }
};

export const useBrowserQuestionImages = (assessmentId: string | null, questions: Question[]) => {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    source: Question[];
    questions: Question[];
  } | null>(null);
  useEffect(() => {
    const onUpdate = (event: Event) => {
      if ((event as CustomEvent<string>).detail === assessmentId) {
        setRevision((current) => current + 1);
      }
    };
    window.addEventListener(UPDATED_EVENT, onUpdate);
    return () => window.removeEventListener(UPDATED_EVENT, onUpdate);
  }, [assessmentId]);
  useEffect(() => {
    if (!assessmentId) return;
    let cancelled = false;
    void loadQuestionImages(assessmentId, questions)
      .then((loaded) => {
        if (cancelled) return;
        setResult({ key: assessmentId, source: questions, questions: loaded });
      })
      .catch(() => {
        if (!cancelled) setResult({ key: assessmentId, source: questions, questions });
      });
    return () => {
      cancelled = true;
    };
  }, [assessmentId, questions, revision]);
  const ready = !assessmentId || (result?.key === assessmentId && result.source === questions);
  return { questions: ready && result ? result.questions : questions, ready };
};

export const readQuestionImage = async (id: string): Promise<Blob | null> => {
  const database = await openDatabase();
  try {
    const image = (await requestValue(
      database.transaction(STORE_IMAGES).objectStore(STORE_IMAGES).get(id),
    )) as StoredImage | undefined;
    return image?.blob ?? null;
  } finally {
    database.close();
  }
};
