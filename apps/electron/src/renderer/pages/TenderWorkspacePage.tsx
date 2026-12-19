import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, FileJson, FolderOpen, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAppShellContext } from '@/context/AppShellContext';
import { cn } from '@/lib/utils';
import type { TenderWorkspaceBundleDto } from '@craft-agent/shared/protocol';
import { buildTenderWorkspaceViewModel, type TenderWorkspaceTabId } from './tender-workspace-view-model';

interface TenderWorkspacePageProps {
  workingDirectory: string;
  projectId: string;
}

export default function TenderWorkspacePage({ workingDirectory, projectId }: TenderWorkspacePageProps) {
  const { t } = useTranslation();
  const { onOpenFile } = useAppShellContext();
  const [bundle, setBundle] = useState<TenderWorkspaceBundleDto | null>(null);
  const [activeTab, setActiveTab] = useState<TenderWorkspaceTabId>('sources');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [requirementTitle, setRequirementTitle] = useState('');
  const [requirementText, setRequirementText] = useState('');
  const [criterionTitle, setCriterionTitle] = useState('');
  const [responseTitle, setResponseTitle] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setBundle(await window.electronAPI.getTenderWorkspace({ workingDirectory, projectId }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [workingDirectory, projectId]);

  useEffect(() => { void load(); }, [load]);
  const view = useMemo(() => bundle ? buildTenderWorkspaceViewModel(bundle) : null, [bundle]);
  const documents = useMemo(() => {
    const workspace = bundle?.workspace as { documents?: Array<{ id?: string }> } | undefined;
    return Array.isArray(workspace?.documents) ? workspace.documents : [];
  }, [bundle]);
  const sourceDocumentId = documents.find((document) => typeof document.id === 'string' && document.id)?.id ?? '';

  const saveRegister = useCallback(async (action: 'upsert_requirements' | 'upsert_criteria' | 'upsert_responses', payload: Record<string, unknown>) => {
    if (!sourceDocumentId) {
      setError(t('tenderWorkspace.saveFailed'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await window.electronAPI.mutateTenderWorkspace({
        workingDirectory,
        target: 'workspace',
        args: { action, projectId, ...payload },
      });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('tenderWorkspace.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [load, projectId, sourceDocumentId, t, workingDirectory]);

  if (loading && !view) {
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading tender workspace...</div>;
  }
  if (error || !view) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-destructive">
        <AlertTriangle className="size-5" />
        <span>{error ?? 'Tender workspace is unavailable.'}</span>
        <Button variant="outline" size="sm" onClick={() => void load()}>Retry</Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex items-center gap-3 border-b px-5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-base font-semibold">{view.title}</h1>
            <ReadinessBadge readiness={view.readiness} stale={false} />
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {view.projectId} · revision {view.revision} · {view.issueCount} issues
          </p>
        </div>
        <Button variant="ghost" size="icon" title="Open workspace model" onClick={() => onOpenFile(view.paths.modelPath)}>
          <FileJson className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" title="Show project folder" onClick={() => void window.electronAPI.showInFolder(view.paths.projectDirectory)}>
          <FolderOpen className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" title="Refresh" disabled={loading} onClick={() => void load()}>
          <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
        </Button>
      </header>

      <section className="border-b px-5 py-3">
        <p className="mb-3 text-xs text-muted-foreground">{t('tenderWorkspace.registerHint')}</p>
        <div className="grid gap-3 md:grid-cols-3">
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const title = requirementTitle.trim();
              const text = requirementText.trim() || title;
              if (!title) return;
              void saveRegister('upsert_requirements', {
                requirements: [{
                  id: `req-${Date.now()}`,
                  title,
                  text,
                  type: 'mandatory',
                  criticality: 'high',
                  source: { documentId: sourceDocumentId },
                  evidenceNeeded: [],
                  status: 'open',
                }],
              }).then(() => {
                setRequirementTitle('');
                setRequirementText('');
              });
            }}
          >
            <input className="rounded border bg-background px-2 py-1 text-sm" value={requirementTitle} onChange={(event) => setRequirementTitle(event.target.value)} placeholder={t('tenderWorkspace.requirementTitle')} />
            <input className="rounded border bg-background px-2 py-1 text-sm" value={requirementText} onChange={(event) => setRequirementText(event.target.value)} placeholder={t('tenderWorkspace.requirementText')} />
            <Button type="submit" size="sm" disabled={saving || !requirementTitle.trim()}>{t('tenderWorkspace.addRequirement')}</Button>
          </form>
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const title = criterionTitle.trim();
              if (!title) return;
              void saveRegister('upsert_criteria', {
                criteria: [{
                  id: `crit-${Date.now()}`,
                  title,
                  method: 'pass_fail',
                  requirementIds: [],
                  source: { documentId: sourceDocumentId },
                  evidenceNeeded: [],
                  status: 'open',
                }],
              }).then(() => setCriterionTitle(''));
            }}
          >
            <input className="rounded border bg-background px-2 py-1 text-sm" value={criterionTitle} onChange={(event) => setCriterionTitle(event.target.value)} placeholder={t('tenderWorkspace.criterionTitle')} />
            <Button type="submit" size="sm" disabled={saving || !criterionTitle.trim()}>{t('tenderWorkspace.addCriterion')}</Button>
          </form>
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const title = responseTitle.trim();
              if (!title) return;
              void saveRegister('upsert_responses', {
                responses: [{
                  id: `resp-${Date.now()}`,
                  title,
                  requirementIds: [],
                  criterionIds: [],
                  evidenceRefs: [],
                  status: 'planned',
                }],
              }).then(() => setResponseTitle(''));
            }}
          >
            <input className="rounded border bg-background px-2 py-1 text-sm" value={responseTitle} onChange={(event) => setResponseTitle(event.target.value)} placeholder={t('tenderWorkspace.responseTitle')} />
            <Button type="submit" size="sm" disabled={saving || !responseTitle.trim()}>{t('tenderWorkspace.addResponse')}</Button>
          </form>
        </div>
      </section>

      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as TenderWorkspaceTabId)} className="flex min-h-0 flex-1 flex-col">
        <div className="overflow-x-auto border-b px-4">
          <TabsList className="h-11 w-max justify-start bg-transparent p-0">
            {view.tabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className="h-11 rounded-none border-b-2 border-transparent px-3 data-[state=active]:border-primary data-[state=active]:bg-transparent">
                <span>{tab.label}</span>
                <span className="ml-1.5 text-xs text-muted-foreground">{tab.count}</span>
                {tab.stale && <AlertTriangle className="ml-1 size-3 text-amber-600" />}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        {view.tabs.map((tab) => (
          <TabsContent key={tab.id} value={tab.id} className="m-0 min-h-0 flex-1 overflow-auto p-4">
            <div className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
              <ReadinessBadge readiness={tab.readiness} stale={tab.stale} />
              <span>{tab.issueCount} issues</span>
            </div>
            <div className="overflow-hidden rounded-md border">
              <div className="grid grid-cols-[minmax(180px,1fr)_minmax(160px,0.7fr)_110px] border-b bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
                <span>Record</span><span>Context</span><span>Status</span>
              </div>
              {tab.rows.length === 0 ? (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">No records</div>
              ) : tab.rows.map((row) => (
                <div key={row.id} className="grid grid-cols-[minmax(180px,1fr)_minmax(160px,0.7fr)_110px] items-center border-b px-3 py-2.5 text-sm last:border-b-0">
                  <span className="truncate font-medium" title={row.title}>{row.title}</span>
                  <span className="truncate text-muted-foreground" title={row.subtitle}>{row.subtitle || '—'}</span>
                  <span className="truncate text-xs text-muted-foreground">{row.status || '—'}</span>
                </div>
              ))}
            </div>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

function ReadinessBadge({ readiness, stale }: { readiness: string; stale: boolean }) {
  const ready = readiness === 'ready' && !stale;
  return (
    <span className={cn(
      'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium',
      ready ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
    )}>
      {ready ? <CheckCircle2 className="size-3" /> : <AlertTriangle className="size-3" />}
      {stale ? 'stale' : readiness.replace('_', ' ')}
    </span>
  );
}
