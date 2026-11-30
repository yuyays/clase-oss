import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from './api-client';
import {
  createLocalAssessment,
  getProject,
  listProjects,
  processLocalDocument,
  replaceLocalQuestions,
  updateLocalAssessment,
  updateProject,
} from './local-projects';

export type AssessmentCategory = 'quiz' | 'midterm' | 'final' | 'practice' | 'other' | null;

export type Assessment = {
  id: string;
  title: string;
  description: string | null;
  assessmentCategory: AssessmentCategory;
  customCategoryLabel: string | null;
  subject: string | null;
  grade: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestDraftVersionId?: string | null;
};

export type AssessmentPayload = {
  title: string;
  description?: string | null;
  assessmentCategory?: AssessmentCategory;
  customCategoryLabel?: string | null;
  subject?: string | null;
  grade?: string | null;
};

export type AssessmentVersion = {
  id: string;
  assessmentId: string;
  versionNumber: number;
  status: 'draft' | 'published';
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CorrectAnswer = {
  label: string | null;
  text: string | null;
};

export type QuestionType = 'multiple_choice' | 'true_false' | 'short_answer' | 'written' | 'other';

export type Question = {
  id?: string;
  assessmentVersionId?: string;
  type: QuestionType;
  prompt: string;
  browserImageKey?: string | null;
  imageUrl?: string | null;
  choices: string[] | null;
  correctAnswer: CorrectAnswer;
  points: number | null;
  orderIndex: number;
  createdAt?: string;
  updatedAt?: string;
};

export type DraftQuestionsResponse = {
  assessmentVersion: AssessmentVersion | null;
  questions: Question[];
};

export type QuestionGenerationJob = {
  id: string;
  status: 'queued' | 'running' | 'success' | 'failed';
  errorMessage: string | null;
  updatedAt: string;
  mode?: 'replace' | 'insert';
  style?: 'rewrite' | 'similar';
  resultQuestionId?: string | null;
  queueWaitMs?: number | null;
  dbReadMs?: number | null;
  dbWriteMs?: number | null;
  elapsedMs?: number | null;
  llmDurationMs?: number | null;
  llmInputTokens?: number | null;
  llmOutputTokens?: number | null;
  llmTotalTokens?: number | null;
  llmProviderRequestId?: string | null;
};

export type RegenerateQuestionResponse = {
  jobId: string;
  status: 'queued' | 'running' | 'success' | 'failed';
};

export type ParsingStatus = {
  status: 'not_started' | 'queued' | 'running' | 'success' | 'failed';
  errorMessage?: string | null;
  questionCount?: number;
  parser?: string | null;
  elapsedMs?: number | null;
  queueWaitMs?: number | null;
  llmMs?: number | null;
  llmPath?: 'text' | 'file' | 'heuristic' | null;
  llmModel?: string | null;
  llmProviderRequestId?: string | null;
  llmOpenAiFileUploadMs?: number | null;
  llmOpenAiResponsesMs?: number | null;
  updatedAt?: string | null;
};

export type UploadAssessmentAssetResponse = {
  assessmentId: string;
  idempotencyReplay?: boolean;
  assetFile: {
    id: string;
    filename?: string | null;
    mimeType?: string | null;
    size?: number | null;
    storagePath?: string | null;
  };
  parsingJob: {
    id: string;
    status: string;
    createdAt?: string | null;
    updatedAt?: string | null;
  };
};

const getAssessment = async (id: string) => (await getProject(id)).assessment;
const getDraftQuestions = async (id: string): Promise<DraftQuestionsResponse> => {
  const project = await getProject(id);
  return { assessmentVersion: project.version, questions: project.questions };
};
const createAssessment = createLocalAssessment;
const updateAssessment = updateLocalAssessment;
const createDraftVersion = async (id: string) => (await getProject(id)).version;
const replaceDraftQuestions = replaceLocalQuestions;
const publishAssessment = async (id: string) => (await getProject(id)).version;
const uploadAssessmentAsset = (id: string, file: File, _options?: { idempotencyKey?: string }) =>
  processLocalDocument(id, file);
const getParsingStatus = async (id: string) => (await getProject(id)).parsing;
const completedGenerations = new Map<string, QuestionGenerationJob>();
const regenerateQuestion = async (
  questionId: string,
  targetCorrectRate: number,
  mode: 'replace' | 'insert',
  style: 'rewrite' | 'similar',
): Promise<RegenerateQuestionResponse> => {
  const project = (await listProjects()).find((project) =>
    project.questions.some((question) => question.id === questionId),
  );
  const question = project?.questions.find((question) => question.id === questionId);
  if (!project || !question) throw new Error('Save the question before generating a variant.');
  const { title, description, assessmentCategory, customCategoryLabel, subject, grade } =
    project.assessment;
  const result = await apiFetch<{ question: Question }>('/generate-question', {
    method: 'POST',
    body: JSON.stringify({
      assessment: { title, description, assessmentCategory, customCategoryLabel, subject, grade },
      question: {
        type: question.type,
        prompt: question.prompt,
        choices: question.choices,
        correctAnswer: question.correctAnswer,
        points: question.points,
        orderIndex: question.orderIndex,
      },
      targetCorrectRate,
      style,
    }),
  });
  const resultQuestionId = mode === 'insert' ? crypto.randomUUID() : questionId;
  await updateProject(project.id, (current) => {
    // Reject a stale response instead of overwriting edits from another tab.
    const existing = current.questions.find((item) => item.id === questionId);
    if (JSON.stringify(existing) !== JSON.stringify(question))
      throw new Error('This question changed while generating. Please try again.');
    const next = {
      ...result.question,
      id: resultQuestionId,
      assessmentVersionId: current.version.id,
      browserImageKey: question.browserImageKey,
    };
    const questions = current.questions.flatMap((item) =>
      item.id === questionId ? (mode === 'insert' ? [item, next] : [next]) : [item],
    );
    return {
      ...current,
      questions: questions.map((item, index) => ({ ...item, orderIndex: index + 1 })),
    };
  });
  const jobId = crypto.randomUUID();
  if (completedGenerations.size >= 100)
    completedGenerations.delete(completedGenerations.keys().next().value!);
  completedGenerations.set(jobId, {
    id: jobId,
    status: 'success',
    errorMessage: null,
    updatedAt: new Date().toISOString(),
    mode,
    style,
    resultQuestionId,
  });
  return { jobId, status: 'success' };
};
const getQuestionGenerationJob = async (id: string) => {
  const result = completedGenerations.get(id);
  if (!result) throw new Error('Processing was interrupted. Please try again.');
  return result;
};
export const useLocalAssessments = () =>
  useQuery({
    queryKey: ['local-assessments'],
    queryFn: async () => (await listProjects()).map((project) => project.assessment),
  });

export const useAssessment = (assessmentId?: string | null) =>
  useQuery({
    queryKey: ['assessment', assessmentId],
    queryFn: () => getAssessment(assessmentId as string),
    enabled: Boolean(assessmentId),
    retry: false,
    refetchOnWindowFocus: false,
  });

export const useDraftQuestions = (assessmentId?: string | null) =>
  useQuery({
    queryKey: ['assessment-questions', assessmentId],
    queryFn: () => getDraftQuestions(assessmentId as string),
    enabled: Boolean(assessmentId),
    retry: false,
    refetchOnWindowFocus: false,
  });

export const useCreateAssessment = () => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: createAssessment,
    onSuccess: () => client.invalidateQueries({ queryKey: ['local-assessments'] }),
  });
};

export const useUpdateAssessment = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      assessmentId,
      payload,
    }: {
      assessmentId: string;
      payload: Partial<AssessmentPayload>;
    }) => updateAssessment(assessmentId, payload),
    onSuccess: async (_data, variables) => {
      await queryClient.invalidateQueries({ queryKey: ['local-assessments'] });
      await queryClient.invalidateQueries({ queryKey: ['assessment', variables.assessmentId] });
    },
  });
};

export const useCreateDraftVersion = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ assessmentId }: { assessmentId: string }) => createDraftVersion(assessmentId),
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['assessment', variables.assessmentId] }),
        queryClient.invalidateQueries({
          queryKey: ['assessment-questions', variables.assessmentId],
        }),
      ]);
    },
  });
};

export const useReplaceDraftQuestions = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      assessmentVersionId,
      questions,
    }: {
      assessmentVersionId: string;
      questions: Question[];
    }) => replaceDraftQuestions(assessmentVersionId, questions),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['assessment-questions'] }),
  });
};

export const usePublishAssessment = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ assessmentId }: { assessmentId: string }) => publishAssessment(assessmentId),
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['assessment', variables.assessmentId] }),
        queryClient.invalidateQueries({
          queryKey: ['assessment-questions', variables.assessmentId],
        }),
      ]);
    },
  });
};

export const useUploadAssessmentAsset = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      assessmentId,
      file,
      idempotencyKey,
    }: {
      assessmentId: string;
      file: File;
      idempotencyKey?: string;
    }) => uploadAssessmentAsset(assessmentId, file, { idempotencyKey }),
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['assessment', variables.assessmentId] }),
        queryClient.invalidateQueries({
          queryKey: ['assessment-questions', variables.assessmentId],
        }),
        queryClient.invalidateQueries({ queryKey: ['parsing-status', variables.assessmentId] }),
      ]);
    },
  });
};

type ParsingStatusQueryOptions = {
  pollNotStarted?: boolean;
};

export const useParsingStatus = (
  assessmentId?: string | null,
  enabled = true,
  options?: ParsingStatusQueryOptions,
) =>
  useQuery({
    queryKey: ['parsing-status', assessmentId],
    queryFn: () => getParsingStatus(assessmentId as string),
    enabled: Boolean(assessmentId && enabled),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (!status) return false;
      if (status === 'queued' || status === 'running') {
        return 1500;
      }
      if (status === 'not_started') {
        return options?.pollNotStarted ? 2000 : false;
      }
      return false;
    },
  });

export const useRegenerateQuestion = () =>
  useMutation({
    mutationFn: ({
      questionId,
      targetCorrectRate,
      mode,
      style,
    }: {
      questionId: string;
      targetCorrectRate: number;
      mode: 'replace' | 'insert';
      style: 'rewrite' | 'similar';
    }) => regenerateQuestion(questionId, targetCorrectRate, mode, style),
  });

export const useQuestionGenerationJob = (jobId?: string | null, enabled = true) =>
  useQuery({
    queryKey: ['question-generation-job', jobId],
    queryFn: () => getQuestionGenerationJob(jobId as string),
    enabled: Boolean(jobId && enabled),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (!status) return false;
      if (status === 'queued' || status === 'running') {
        return 2500;
      }
      return false;
    },
  });
