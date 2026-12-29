import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { documentKey, usePlanningStore, type PlanningBoardItem, type PlanningBoardItemMeta, type PlanningBoardItemUsage, type PlanningBoardKind, type PlanningBoardSection, type PlanningBoardStatus, type PlanningBoardVerdict, type PlanningFile } from '@/stores/planning-store';
import { useI18n } from '@/stores/language-store';
import { boardKinds, boardStatuses } from './planning-board-model';
import { PlanningMedia } from './planning-media';

const textClass = 'w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-[13px] leading-6 outline-none focus-visible:ring-2 focus-visible:ring-ring';

function SelectDropdown({
  label,
  ariaLabel,
  value,
  placeholder,
  options,
  disabled = false,
  onChange,
}: {
  label?: string;
  ariaLabel: string;
  value: string;
  placeholder: string;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
  onChange: (next: string) => void;
}) {
  const active = options.find(opt => opt.value === value);
  return (
    <div className={`grid gap-1.5 text-xs font-medium ${disabled ? 'opacity-60' : ''}`}>
      {label && <span>{label}</span>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" disabled={disabled} aria-label={ariaLabel} className="h-9 w-full justify-between px-3 text-xs font-normal">
            <span className="truncate">{active?.label || placeholder}</span>
            <ChevronDown className="ml-2 h-3.5 w-3.5 shrink-0 opacity-60" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-64 min-w-[12rem] overflow-y-auto">
          {options.map(opt => (
            <DropdownMenuItem key={opt.value || '__empty__'} onSelect={() => onChange(opt.value)}>
              <Check className={`mr-2 h-3.5 w-3.5 ${opt.value === value ? 'opacity-100' : 'opacity-0'}`} />
              <span className="truncate">{opt.label}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function DebouncedTextarea({
  value,
  onCommit,
  ...props
}: {
  value: string;
  onCommit: (next: string) => void;
  'aria-label': string;
  className?: string;
  rows?: number;
  maxLength?: number;
  placeholder?: string;
}) {
  const [local, setLocal] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = useRef(false);
  const latestCommit = useRef(onCommit);
  latestCommit.current = onCommit;
  const latestLocal = useRef(local);
  latestLocal.current = local;

  useEffect(() => {
    if (!dirty.current) setLocal(value);
  }, [value]);

  useEffect(() => () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
      if (dirty.current) {
        dirty.current = false;
        latestCommit.current(latestLocal.current);
      }
    }
  }, []);

  const flush = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (dirty.current) {
      dirty.current = false;
      latestCommit.current(latestLocal.current);
    }
  };

  return (
    <textarea
      {...props}
      value={local}
      onChange={event => {
        const next = event.target.value;
        setLocal(next);
        latestLocal.current = next;
        dirty.current = true;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(flush, 220);
      }}
      onBlur={flush}
    />
  );
}

export function StatusSelect({ value, onChange }: { value?: PlanningBoardStatus; onChange: (value: PlanningBoardStatus | undefined) => void }) {
  const { t } = useI18n();
  return (
    <SelectDropdown
      label={t('Status')}
      ariaLabel={t('Content status')}
      value={value || ''}
      placeholder={t('No status')}
      options={[{ value: '', label: t('No status') }, ...boardStatuses.map(status => ({ value: status.id, label: t(status.label) }))]}
      onChange={next => onChange((next || undefined) as PlanningBoardStatus | undefined)}
    />
  );
}
export function SectionEditor({ section, files, onChange }: { section: PlanningBoardSection; files: PlanningFile[]; onChange: (patch: Partial<PlanningBoardSection>) => void }) {
  const { t } = useI18n();
  const images = files.filter(file => file.path.startsWith('assets/') && file.mimeType.startsWith('image/'));
  const [previewBody, setPreviewBody] = useState(false);
  const coverOptions = [
    { value: '', label: t('No cover') },
    ...(section.cover && !images.some(file => file.path === section.cover) ? [{ value: section.cover, label: t('{path} (unavailable)', { path: section.cover }) }] : []),
    ...images.map(file => ({ value: file.path, label: file.path })),
  ];
  return <div className="space-y-5 rounded-xl border border-primary/20 bg-card p-5">
    <label className="grid gap-1.5 text-xs font-medium">{t('Title')}<Input aria-label={t('Category title')} value={section.title} maxLength={200} onChange={event => onChange({ title: event.target.value })} /></label>
    <div className="grid gap-4 @min-[550px]/board:grid-cols-2">
      <SelectDropdown label={t('View type')} ariaLabel={t('Category kind')} value={section.kind} placeholder={t('Section')} options={boardKinds.map(kind => ({ value: kind.id, label: t(kind.label) }))} onChange={next => onChange({ kind: next as PlanningBoardSection['kind'] })} />
      <StatusSelect value={section.status} onChange={status => onChange({ status })} />
    </div>
    <label className="grid gap-1.5 text-xs font-medium">{t('Summary')}<DebouncedTextarea key={`${section.id}:summary`} aria-label={t('Category summary')} value={section.summary || ''} maxLength={2000} rows={2} onCommit={next => onChange({ summary: next || undefined })} className={textClass} /></label>
    <SelectDropdown label={t('Cover image')} ariaLabel={t('Cover image')} value={section.cover || ''} placeholder={t('No cover')} options={coverOptions} onChange={next => onChange({ cover: next || undefined })} />
    <div className="grid gap-1.5 text-xs font-medium">
      <div className="flex items-center justify-between gap-2">
        <span>{t('Content · Markdown')}</span>
        <button type="button" onClick={() => setPreviewBody(v => !v)} className="text-[11px] font-normal text-primary hover:underline">{previewBody ? t('Edit Markdown') : t('Preview')}</button>
      </div>
      {previewBody ? (
        <div className="min-h-36 rounded-lg border border-border bg-background p-3">
          {section.body ? <MarkdownContent content={section.body} className="text-[13px] leading-6" /> : <p className="text-xs text-muted-foreground">{t('Nothing to preview yet.')}</p>}
        </div>
      ) : (
        <DebouncedTextarea key={`${section.id}:body`} aria-label={t('Category body')} value={section.body || ''} rows={8} onCommit={next => onChange({ body: next })} className={`${textClass} font-mono text-xs`} placeholder={t('Context, decisions and links for this section.')} />
      )}
    </div>
    <p className="text-[11px] text-muted-foreground">{t('Changes save automatically. Switch to reading to view the full section.')}</p>
  </div>;
}
export function ItemEditor({ item, sectionKind, workspaceId, planId, files, onChange, onFiles }: { item: PlanningBoardItem; sectionKind?: PlanningBoardKind; workspaceId: string; planId: string; files: PlanningFile[]; onChange: (patch: Partial<PlanningBoardItem>) => void; onFiles: () => void }) {
  const { t } = useI18n();
  const locationKey = documentKey(workspaceId, planId, 'location');
  const comparisonDraft = usePlanningStore.getState().locations[locationKey]?.comparisonDrafts?.[item.id];
  const onComparisonDraft = (draft: { before: string; after: string }) => {
    const store = usePlanningStore.getState();
    store.setLocation(locationKey, { comparisonDrafts: { ...store.locations[locationKey]?.comparisonDrafts, [item.id]: draft } });
  };
  const assets = files.filter(file => file.path.startsWith('assets/')), images = assets.filter(file => file.mimeType.startsWith('image/'));
  const [compare, setCompare] = useState(comparisonDraft || { before: item.compare?.before || '', after: item.compare?.after || '' });
  const [previewBody, setPreviewBody] = useState(false);
  const [tagsDraft, setTagsDraft] = useState((item.meta?.tags || []).join(', '));
  const [scopeDraft, setScopeDraft] = useState((item.meta?.scope || []).join(', '));
  const [alternativesDraft, setAlternativesDraft] = useState((item.meta?.alternatives || []).join(', '));
  useEffect(() => { setTagsDraft((item.meta?.tags || []).join(', ')); }, [item.id, item.meta?.tags?.join(',')]);
  useEffect(() => { setScopeDraft((item.meta?.scope || []).join(', ')); }, [item.id, item.meta?.scope?.join(',')]);
  useEffect(() => { setAlternativesDraft((item.meta?.alternatives || []).join(', ')); }, [item.id, item.meta?.alternatives?.join(',')]);
  useEffect(() => { setCompare(item.compare ? { before: item.compare.before, after: item.compare.after } : comparisonDraft || { before: '', after: '' }); }, [item.id, item.compare?.before, item.compare?.after]);
  const galleryOptions = assets.filter(file => !item.media?.some(media => media.path === file.path)).map(file => ({ value: file.path, label: file.path }));
  const attachmentOptions = assets.filter(file => !item.attachments?.some(att => att.path === file.path)).map(file => ({ value: file.path, label: file.path }));
  const updateMeta = (patch: Partial<PlanningBoardItemMeta>) => {
    const next: PlanningBoardItemMeta = { ...item.meta, ...patch };
    for (const key of Object.keys(next) as Array<keyof PlanningBoardItemMeta>) {
      const val = next[key];
      if (val === undefined || val === '' || (typeof val === 'number' && !Number.isFinite(val)) || (Array.isArray(val) && val.length === 0)) {
        delete next[key];
      }
    }
    if (next.metric) {
      if (typeof next.metric.progress === 'number' && !Number.isFinite(next.metric.progress)) {
        const cleanedMetric = { ...next.metric };
        delete cleanedMetric.progress;
        next.metric = cleanedMetric;
      }
    }
    onChange({ meta: Object.keys(next).length ? next : undefined });
  };
  const updateUsage = (patch: Partial<PlanningBoardItemUsage>) => {
    const next: PlanningBoardItemUsage = { ...item.meta?.usage, ...patch };
    for (const key of Object.keys(next) as Array<keyof PlanningBoardItemUsage>) {
      const val = next[key];
      if (val === undefined || val === '' || (typeof val === 'number' && !Number.isFinite(val))) {
        delete next[key];
      }
    }
    updateMeta({ usage: Object.keys(next).length ? next : undefined });
  };
  const hasMetricValue = Boolean(item.meta?.metric?.value?.trim());
  return <div className="space-y-5 rounded-xl border border-primary/20 bg-card p-5">
    <label className="grid gap-1.5 text-xs font-medium">{t('Title')}<Input aria-label={t('Item title')} value={item.title} maxLength={200} onChange={event => onChange({ title: event.target.value })} /></label>
    <StatusSelect value={item.status} onChange={status => onChange({ status })} />
    <div className="grid gap-1.5 text-xs font-medium">
      <div className="flex items-center justify-between gap-2">
        <span>{t('Content · Markdown')}</span>
        <button type="button" onClick={() => setPreviewBody(v => !v)} className="text-[11px] font-normal text-primary hover:underline">{previewBody ? t('Edit Markdown') : t('Preview')}</button>
      </div>
      {previewBody ? (
        <div className="min-h-36 rounded-lg border border-border bg-background p-3">
          {item.body ? <MarkdownContent content={item.body} className="text-[13px] leading-6" /> : <p className="text-xs text-muted-foreground">{t('Nothing to preview yet.')}</p>}
        </div>
      ) : (
        <DebouncedTextarea key={`${item.id}:body`} aria-label={t('Item body')} value={item.body || ''} rows={8} onCommit={next => onChange({ body: next })} className={`${textClass} font-mono text-xs`} />
      )}
    </div>
    <label className="grid gap-1.5 text-xs font-medium">{t('Prompt / next iteration')}<DebouncedTextarea key={`${item.id}:prompt`} aria-label={t('Item prompt')} value={item.prompt || ''} rows={3} onCommit={next => onChange({ prompt: next || undefined })} className={textClass} /></label>
    <label className="grid gap-1.5 text-xs font-medium">{t('Source URL')}<Input aria-label={t('Item source')} value={item.source || ''} onChange={event => onChange({ source: event.target.value || undefined })} placeholder="https://…" /></label>
    <section className="space-y-3 rounded-lg border border-border/70 bg-muted/10 p-3.5">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Update metadata')}</h3>
      <div className="grid gap-3 @min-[550px]/board:grid-cols-2">
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Commit')}
          <Input aria-label={t('Commit reference')} value={item.meta?.commitRef || ''} maxLength={80} placeholder="e.g. a1b2c3d" className="font-mono text-xs" onChange={event => updateMeta({ commitRef: event.target.value.trim() || undefined })} />
        </label>
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Branch')}
          <Input aria-label={t('Branch name')} value={item.meta?.branch || ''} maxLength={120} placeholder="e.g. feat/timeline" className="font-mono text-xs" onChange={event => updateMeta({ branch: event.target.value.trim() || undefined })} />
        </label>
      </div>
      <div className="grid gap-3 @min-[550px]/board:grid-cols-2">
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Test summary')}
          <Input aria-label={t('Test summary')} value={item.meta?.testSummary || ''} maxLength={200} placeholder={t('e.g. 24 passed, 0 failed')} onChange={event => updateMeta({ testSummary: event.target.value || undefined })} />
        </label>
        <SelectDropdown
          label={t('Verdict')}
          ariaLabel={t('Update verdict')}
          value={item.meta?.verdict || ''}
          placeholder={t('None')}
          options={[
            { value: '', label: t('None') },
            { value: 'pass', label: t('Pass') },
            { value: 'warn', label: t('Warn') },
            { value: 'fail', label: t('Fail') },
            { value: 'info', label: t('Info') },
          ]}
          onChange={next => updateMeta({ verdict: (next || undefined) as PlanningBoardVerdict | undefined })}
        />
      </div>
      <div className="grid gap-3 @min-[550px]/board:grid-cols-2">
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Tags (comma-separated)')}
          <Input
            aria-label={t('Tags')}
            value={tagsDraft}
            placeholder={t('e.g. ui, backend, release')}
            onChange={event => {
              const raw = event.target.value;
              setTagsDraft(raw);
              const parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
              updateMeta({ tags: parsed.length ? parsed : undefined });
            }}
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Duration (min)')}
          <Input
            type="number"
            min={0}
            max={43200}
            step="1"
            aria-label={t('Duration (min)')}
            value={typeof item.meta?.durationMs === 'number' && item.meta.durationMs > 0 ? Math.round((item.meta.durationMs / 60_000) * 100) / 100 : ''}
            placeholder="e.g. 24"
            className="font-mono text-xs tabular-nums"
            onChange={event => {
              const raw = event.target.value;
              if (!raw) {
                updateMeta({ durationMs: undefined });
                return;
              }
              const num = Number(raw);
              if (!Number.isFinite(num)) return;
              const clampedMins = Math.min(43200, Math.max(0, num));
              const nextMs = Math.round(clampedMins * 60_000);
              updateMeta({ durationMs: nextMs > 0 ? nextMs : undefined });
            }}
          />
        </label>
      </div>
      <div className="border-t border-border/50 pt-3">
        <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Token & cost usage')}</p>
        <div className="grid gap-3 @min-[550px]/board:grid-cols-3">
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Total tokens')}
            <Input
              type="number"
              min={0}
              max={1_000_000_000}
              aria-label={t('Total tokens')}
              value={item.meta?.usage?.totalTokens ?? ''}
              placeholder="e.g. 42800"
              className="font-mono text-xs tabular-nums"
              onChange={event => {
                const raw = event.target.value;
                if (!raw) {
                  updateUsage({ totalTokens: undefined });
                  return;
                }
                const num = Number(raw);
                if (!Number.isFinite(num)) return;
                updateUsage({ totalTokens: Math.min(1_000_000_000, Math.max(0, Math.round(num))) });
              }}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Cost (USD)')}
            <Input
              type="number"
              min={0}
              max={100_000}
              step="0.01"
              aria-label={t('Cost (USD)')}
              value={item.meta?.usage?.costUsd ?? ''}
              placeholder="e.g. 0.14"
              className="font-mono text-xs tabular-nums"
              onChange={event => {
                const raw = event.target.value;
                if (!raw) {
                  updateUsage({ costUsd: undefined });
                  return;
                }
                const num = Number(raw);
                if (!Number.isFinite(num)) return;
                updateUsage({ costUsd: Math.min(100_000, Math.max(0, num)) });
              }}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Model')}
            <Input
              aria-label={t('Model')}
              value={item.meta?.usage?.model || ''}
              maxLength={128}
              placeholder="e.g. claude-sonnet-4"
              className="font-mono text-xs"
              onChange={event => updateUsage({ model: event.target.value.trim() || undefined })}
            />
          </label>
        </div>
      </div>
    </section>

    {sectionKind === 'rules' && (
      <section className="space-y-3 rounded-lg border border-border/70 bg-muted/10 p-3.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Rule details')}</h3>
        <div className="grid gap-3 @min-[550px]/board:grid-cols-2">
          <SelectDropdown
            label={t('Severity')}
            ariaLabel={t('Rule severity')}
            value={item.meta?.severity || ''}
            placeholder={t('None')}
            options={[
              { value: '', label: t('None') },
              { value: 'must', label: t('Mandatory') },
              { value: 'should', label: t('Recommended') },
              { value: 'info', label: t('Guideline') },
            ]}
            onChange={next => updateMeta({ severity: (next || undefined) as PlanningBoardItemMeta['severity'] })}
          />
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Enforcement')}
            <Input
              aria-label={t('Enforcement')}
              value={item.meta?.enforcement || ''}
              maxLength={240}
              placeholder="e.g. CI check, Code review"
              onChange={event => updateMeta({ enforcement: event.target.value || undefined })}
            />
          </label>
        </div>
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Scope (comma-separated)')}
          <Input
            aria-label={t('Scope')}
            value={scopeDraft}
            placeholder="e.g. git, unity, test"
            onChange={event => {
              const raw = event.target.value;
              setScopeDraft(raw);
              const parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
              updateMeta({ scope: parsed.length ? parsed : undefined });
            }}
          />
        </label>
      </section>
    )}

    {sectionKind === 'risks' && (
      <section className="space-y-3 rounded-lg border border-border/70 bg-muted/10 p-3.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Risk details')}</h3>
        <div className="grid gap-3 @min-[550px]/board:grid-cols-2">
          <SelectDropdown
            label={t('Impact')}
            ariaLabel={t('Risk impact')}
            value={item.meta?.impact || ''}
            placeholder={t('None')}
            options={[
              { value: '', label: t('None') },
              { value: 'low', label: t('Low') },
              { value: 'medium', label: t('Medium') },
              { value: 'high', label: t('High') },
              { value: 'critical', label: t('Critical') },
            ]}
            onChange={next => updateMeta({ impact: (next || undefined) as PlanningBoardItemMeta['impact'] })}
          />
          <SelectDropdown
            label={t('Likelihood')}
            ariaLabel={t('Risk likelihood')}
            value={item.meta?.likelihood || ''}
            placeholder={t('None')}
            options={[
              { value: '', label: t('None') },
              { value: 'low', label: t('Low') },
              { value: 'medium', label: t('Medium') },
              { value: 'high', label: t('High') },
            ]}
            onChange={next => updateMeta({ likelihood: (next || undefined) as PlanningBoardItemMeta['likelihood'] })}
          />
        </div>
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Mitigation')}
          <Input
            aria-label={t('Mitigation')}
            value={item.meta?.mitigation || ''}
            maxLength={1200}
            placeholder={t('How to reduce or avoid this risk…')}
            onChange={event => updateMeta({ mitigation: event.target.value || undefined })}
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Kill-switch')}
          <Input
            aria-label={t('Kill-switch')}
            value={item.meta?.killSwitch || ''}
            maxLength={1200}
            placeholder={t('Immediate fallback trigger…')}
            onChange={event => updateMeta({ killSwitch: event.target.value || undefined })}
          />
        </label>
      </section>
    )}

    {sectionKind === 'decisions' && (
      <section className="space-y-3 rounded-lg border border-border/70 bg-muted/10 p-3.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Decision details')}</h3>
        <SelectDropdown
          label={t('Decision state')}
          ariaLabel={t('Decision state')}
          value={item.meta?.decisionState || ''}
          placeholder={t('Proposed')}
          options={[
            { value: 'proposed', label: t('Proposed') },
            { value: 'accepted', label: t('Accepted') },
            { value: 'superseded', label: t('Superseded') },
            { value: 'rejected', label: t('Rejected') },
          ]}
          onChange={next => updateMeta({ decisionState: (next || undefined) as PlanningBoardItemMeta['decisionState'] })}
        />
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Rationale')}
          <DebouncedTextarea
            key={`${item.id}:rationale`}
            aria-label={t('Rationale')}
            value={item.meta?.rationale || ''}
            maxLength={1200}
            rows={2}
            onCommit={next => updateMeta({ rationale: next || undefined })}
            className={textClass}
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium">
          {t('Alternatives considered (comma-separated)')}
          <Input
            aria-label={t('Alternatives considered')}
            value={alternativesDraft}
            placeholder="e.g. Option A, Option B"
            onChange={event => {
              const raw = event.target.value;
              setAlternativesDraft(raw);
              const parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
              updateMeta({ alternatives: parsed.length ? parsed : undefined });
            }}
          />
        </label>
      </section>
    )}

    {sectionKind === 'metrics' && (
      <section className="space-y-3 rounded-lg border border-border/70 bg-muted/10 p-3.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Metric details')}</h3>
        <div className="grid gap-3 @min-[550px]/board:grid-cols-3">
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Value')}
            <Input
              aria-label={t('Metric value')}
              value={item.meta?.metric?.value || ''}
              maxLength={64}
              placeholder="e.g. 98.4"
              className="font-mono text-xs tabular-nums"
              onChange={event => {
                const value = event.target.value;
                updateMeta({ metric: value.trim() ? { ...item.meta?.metric, value } : undefined });
              }}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Unit')}
            <Input
              aria-label={t('Metric unit')}
              value={item.meta?.metric?.unit || ''}
              maxLength={32}
              disabled={!hasMetricValue}
              placeholder="e.g. ms, %"
              onChange={event => {
                if (!item.meta?.metric?.value?.trim()) return;
                updateMeta({ metric: { ...item.meta.metric, unit: event.target.value || undefined } });
              }}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Target')}
            <Input
              aria-label={t('Metric target')}
              value={item.meta?.metric?.target || ''}
              maxLength={64}
              disabled={!hasMetricValue}
              placeholder="e.g. <100ms"
              onChange={event => {
                if (!item.meta?.metric?.value?.trim()) return;
                updateMeta({ metric: { ...item.meta.metric, target: event.target.value || undefined } });
              }}
            />
          </label>
        </div>
        <div className="grid gap-3 @min-[550px]/board:grid-cols-2">
          <SelectDropdown
            label={t('Trend')}
            ariaLabel={t('Metric trend')}
            value={item.meta?.metric?.trend || ''}
            placeholder={t('None')}
            disabled={!hasMetricValue}
            options={[
              { value: '', label: t('None') },
              { value: 'up', label: t('Up') },
              { value: 'down', label: t('Down') },
              { value: 'flat', label: t('Flat') },
            ]}
            onChange={next => {
              if (!item.meta?.metric?.value?.trim()) return;
              updateMeta({ metric: { ...item.meta.metric, trend: (next || undefined) as 'up' | 'down' | 'flat' | undefined } });
            }}
          />
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Progress (%)')}
            <Input
              type="number"
              min={0}
              max={100}
              disabled={!hasMetricValue}
              aria-label={t('Metric progress')}
              value={item.meta?.metric?.progress ?? ''}
              placeholder="0–100"
              className="font-mono text-xs tabular-nums"
              onChange={event => {
                if (!item.meta?.metric?.value?.trim()) return;
                const raw = event.target.value;
                if (!raw) {
                  updateMeta({ metric: { ...item.meta.metric, progress: undefined } });
                  return;
                }
                const num = Number(raw);
                if (!Number.isFinite(num)) return;
                updateMeta({ metric: { ...item.meta.metric, progress: Math.min(100, Math.max(0, num)) } });
              }}
            />
          </label>
        </div>
      </section>
    )}

    {sectionKind === 'roadmap' && (
      <section className="space-y-3 rounded-lg border border-border/70 bg-muted/10 p-3.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Roadmap details')}</h3>
        <div className="grid gap-3 @min-[550px]/board:grid-cols-3">
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Phase')}
            <Input
              aria-label={t('Phase')}
              value={item.meta?.phase || ''}
              maxLength={64}
              placeholder="e.g. V1 Core"
              onChange={event => updateMeta({ phase: event.target.value || undefined })}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Target date')}
            <Input
              aria-label={t('Target date')}
              value={item.meta?.targetDate || ''}
              maxLength={64}
              placeholder="e.g. Q1 2027"
              onChange={event => updateMeta({ targetDate: event.target.value || undefined })}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium">
            {t('Progress (%)')}
            <Input
              type="number"
              min={0}
              max={100}
              aria-label={t('Progress (%)')}
              value={item.meta?.progress ?? ''}
              placeholder="0–100"
              className="font-mono text-xs tabular-nums"
              onChange={event => {
                const raw = event.target.value;
                if (!raw) {
                  updateMeta({ progress: undefined });
                  return;
                }
                const num = Number(raw);
                if (!Number.isFinite(num)) return;
                updateMeta({ progress: Math.min(100, Math.max(0, num)) });
              }}
            />
          </label>
        </div>
      </section>
    )}
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('Timeline attachments')}</h3>
        <button type="button" onClick={onFiles} className="text-xs text-primary underline-offset-4 hover:underline">{t('Upload files')}</button>
      </div>
      <SelectDropdown
        ariaLabel={t('Add attachment file')}
        value=""
        placeholder={t('Attach a file from assets/…')}
        options={attachmentOptions}
        onChange={next => {
          if (!next) return;
          const id = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `att-${Date.now()}`;
          onChange({ attachments: [...(item.attachments || []), { id, path: next }] });
        }}
      />
      {item.attachments?.map((att, index) => (
        <div key={att.id || att.path} className="mt-3 rounded-lg border border-border p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[11px] text-muted-foreground" title={att.path}>{att.path}</span>
            <button type="button" className="shrink-0 text-xs text-destructive" onClick={() => onChange({ attachments: item.attachments?.filter((_, i) => i !== index) })}>{t('Remove')}</button>
          </div>
          <label className="grid gap-1.5 text-xs">
            {t('Caption')}
            <Input
              aria-label={t('Caption for {path}', { path: att.path })}
              value={att.caption || ''}
              placeholder={t('Describe this screenshot or artifact…')}
              onChange={event => onChange({ attachments: item.attachments?.map((entry, i) => i === index ? { ...entry, caption: event.target.value || undefined } : entry) })}
            />
          </label>
        </div>
      ))}
    </section>
    <section><div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold">{t('Media gallery')}</h3><button type="button" onClick={onFiles} className="text-xs text-primary underline-offset-4 hover:underline">{t('Upload files')}</button></div>
      <SelectDropdown ariaLabel={t('Add gallery file')} value="" placeholder={t('Link a file…')} options={galleryOptions} onChange={next => { if (next) onChange({ media: [...(item.media || []), { path: next }] }); }} />
      {item.media?.map((media, index) => <div key={media.path} className="mt-3 rounded-lg border border-border p-3"><PlanningMedia workspaceId={workspaceId} planId={planId} path={media.path} label={media.label} alt={media.alt} /><label className="grid gap-1.5 text-xs">{t('Alt text')}<Input aria-label={t('Alt text for {path}', { path: media.path })} value={media.alt || ''} onChange={event => onChange({ media: item.media?.map((entry, i) => i === index ? { ...entry, alt: event.target.value } : entry) })} /></label><button type="button" className="mt-3 text-xs text-destructive" onClick={() => onChange({ media: item.media?.filter((_, i) => i !== index) })}>{t('Remove from gallery')}</button></div>)}
    </section>
    <section><h3 className="mb-3 text-sm font-semibold">{t('Before / after comparison')}</h3><div className="grid gap-4 @min-[550px]/board:grid-cols-2">{(['before', 'after'] as const).map(which => {
      const compareOptions = [
        { value: '', label: t('Choose an image…') },
        ...(compare[which] && !images.some(file => file.path === compare[which]) ? [{ value: compare[which], label: t('{path} (unavailable)', { path: compare[which] }) }] : []),
        ...images.map(file => ({ value: file.path, label: file.path })),
      ];
      return <SelectDropdown key={which} label={which === 'before' ? t('Before') : t('After')} ariaLabel={which === 'before' ? t('Comparison before') : t('Comparison after')} value={compare[which]} placeholder={t('Choose an image…')} options={compareOptions} onChange={val => { const next = { ...compare, [which]: val }; setCompare(next); onComparisonDraft(next); onChange({ compare: next.before && next.after ? { mode: item.compare?.mode || 'slider', ...next } : undefined }); }} />;
    })}</div>{Boolean(compare.before) !== Boolean(compare.after) && <p className="mt-2 text-[11px] text-muted-foreground">{t('Choose both images to publish the comparison. Your partial selection is saved on this device.')}</p>}</section>
    <p className="text-[11px] text-muted-foreground">{t('Changes save automatically. Switch to reading to preview this item.')}</p>
  </div>;
}
