import { useRef, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { useCreateAssessment, useLocalAssessments } from '@/lib/assessment-api';
import { importProject } from '@/lib/local-projects';
import { useLocale } from './locale';

export const LocalProjectsPanel = () => {
  const { locale } = useLocale();
  const ja = locale === 'ja';
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const client = useQueryClient();
  const { data: projects = [], error: loadError } = useLocalAssessments();
  const create = useCreateAssessment();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openFile = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const assessment = await importProject(file);
      await client.invalidateQueries({ queryKey: ['local-assessments'] });
      await navigate({ to: '/editor/$assessmentId', params: { assessmentId: assessment.id } });
    } catch {
      setError(
        ja
          ? 'プロジェクトを開けませんでした。Claseのプロジェクトファイルとブラウザーの空き容量を確認してください。'
          : 'Could not open this project. Check that it is a Clase project file and that browser storage has space.',
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-3" aria-labelledby="local-projects-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="local-projects-title" className="text-lg font-semibold">
          {ja ? 'このブラウザーのプロジェクト' : 'Projects in this browser'}
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy || create.isPending}
            onClick={() => input.current?.click()}
          >
            {busy
              ? ja
                ? '開いています…'
                : 'Opening…'
              : ja
                ? 'プロジェクトを開く'
                : 'Open project file'}
          </Button>
          <Button
            variant="outline"
            disabled={busy || create.isPending}
            onClick={async () => {
              setError(null);
              try {
                const assessment = await create.mutateAsync({
                  title: ja ? '無題の課題' : 'Untitled assessment',
                });
                await navigate({
                  to: '/editor/$assessmentId',
                  params: { assessmentId: assessment.id },
                });
              } catch {
                setError(
                  ja
                    ? 'ブラウザーに保存できませんでした。サイトの保存設定を確認してください。'
                    : 'Could not save in this browser. Check site storage permissions.',
                );
              }
            }}
          >
            {ja ? '空の課題を作成' : 'Start blank'}
          </Button>
          <input
            ref={input}
            type="file"
            accept=".clase.json,application/json"
            aria-label={ja ? 'Claseプロジェクトファイル' : 'Clase project file'}
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void openFile(file);
            }}
          />
        </div>
      </div>
      <p className="max-w-2xl text-sm text-muted-foreground">
        {ja
          ? '編集内容はこのブラウザーに自動保存されます。サイトデータを消す前や、別の端末で開くときはプロジェクトをダウンロードしてください。文書の解析にはAI処理用のサーバーを使用します。'
          : 'Edits autosave in this browser. Download a project before clearing site data or moving to another device. Document extraction uses an AI-processing server.'}
      </p>
      {error || loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {error ??
            (ja
              ? '保存済みのプロジェクトを読み込めませんでした。サイトの保存設定を確認してください。'
              : 'Could not read saved projects. Check site storage permissions.')}
        </p>
      ) : null}
      {projects.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {projects.map((project) => (
            <li key={project.id}>
              <Link
                to="/editor/$assessmentId"
                params={{ assessmentId: project.id }}
                className="flex items-center justify-between gap-4 py-3 text-sm underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                <span className="min-w-0 truncate font-medium">{project.title}</span>
                <time
                  className="shrink-0 text-xs text-muted-foreground"
                  dateTime={project.updatedAt}
                >
                  {new Date(project.updatedAt).toLocaleDateString(ja ? 'ja-JP' : 'en-US')}
                </time>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
};
