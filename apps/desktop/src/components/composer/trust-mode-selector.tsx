import { useMemo, useState } from 'react';
import { Check, ChevronDown, Settings2, Shield, ShieldCheck } from 'lucide-react';
import { Popover } from 'radix-ui';
import type { RuntimeAdapterCapabilities, RuntimeType, UnifiedPermissionMode, WorkMode } from '@atris-agent-code/domain';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { EffectiveProtectionPanel, computeLocalEffectivePolicy, permissionModeLabel } from '@/components/shared/PermissionModeSelector';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';
import { useSettingsStore, type TrustMode } from '@/stores/settings-store';

const MODES: readonly {
  id: TrustMode;
  label: string;
  unifiedMode: UnifiedPermissionMode;
  desc: string;
}[] = [
  {
    id: 'Review Driven',
    label: 'Ask',
    unifiedMode: 'supervised',
    desc: 'Ask before starting plans and making changes.',
  },
  {
    id: 'Balanced',
    label: 'Review',
    unifiedMode: 'supervised',
    desc: 'See edits live in the project. Review and tests still run, and you decide what to undo.',
  },
  {
    id: 'Autonomous',
    label: 'Auto',
    unifiedMode: 'auto_safe',
    desc: 'Run plans and allowed actions automatically. Git push still asks.',
  },
  {
    id: 'Candidate',
    label: 'Review + Candidate',
    unifiedMode: 'supervised',
    desc: 'Compare parallel solutions, then choose one to review.',
  },
];

const ACTIONS = [
  { id: 'fileWrite', label: 'File changes', description: 'Create and edit files in the agent workspace.' },
  { id: 'gitCommit', label: 'Git commits', description: 'Record local changes in Git.' },
  { id: 'packageInstall', label: 'Package installation', description: 'Install dependencies needed for the task.' },
] as const;

type AutomationOptions = import('@/stores/orchestrator-preferences-store').OrchestratorPreferences['automationSettings'];

export function AutomationSettingsFields({
  compact = false, automationSettings, setAutomationSettings,
}: {
  compact?: boolean;
  automationSettings: AutomationOptions;
  setAutomationSettings: (patch: Partial<AutomationOptions>) => void;
}) {
  const { t } = useI18n();
  const overrideCount = ACTIONS.filter((action) => automationSettings[action.id] !== null).length;

  return (
    <div className="space-y-3">
      <div className="divide-y divide-border">
        {ACTIONS.map((action) => (
          <div
            key={action.id}
            className={cn(
              'flex flex-wrap items-center justify-between gap-3',
              compact ? 'py-2.5' : 'py-4',
            )}
          >
            <div className="min-w-0 flex-1 basis-44">
              <Label htmlFor={action.id}>{t(action.label)}</Label>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t(action.description)}</p>
            </div>
            <select
              id={action.id}
              className="h-9 max-w-full rounded-md border border-input bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={automationSettings[action.id] === null ? 'default' : automationSettings[action.id] ? 'auto' : 'ask'}
              onChange={(event) => setAutomationSettings({ [action.id]: event.target.value === 'default' ? null : event.target.value === 'auto' })}
            >
              <option value="default">{t('Mode default')}</option>
              <option value="auto">{t('Allow automatically')}</option>
              <option value="ask">{t('Ask first')}</option>
            </select>
          </div>
        ))}
      </div>
      {overrideCount > 0 && (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setAutomationSettings({ fileWrite: null, gitCommit: null, packageInstall: null })}
          >
            {t('Reset to mode defaults')}
          </Button>
        </div>
      )}
    </div>
  );
}

export interface TrustModeSelectorProps {
  value?: TrustMode;
  onChange?: (mode: TrustMode) => void;
  runtimeType?: RuntimeType;
  workMode?: WorkMode;
  isolated?: boolean;
  capabilities?: RuntimeAdapterCapabilities;
}

export function TrustModeSelector({
  value,
  onChange,
  runtimeType = 'codex',
  workMode = 'auto',
  isolated = false,
  capabilities,
}: TrustModeSelectorProps = {}) {
  const { t } = useI18n();
  const { trustMode: storeTrustMode, setTrustMode: storeSetTrustMode, automationSettings, setAutomationSettings } = useSettingsStore();
  const activeTrustMode = value ?? storeTrustMode;
  const updateTrustMode = onChange ?? storeSetTrustMode;

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const selectedMode = MODES.find((mode) => mode.id === activeTrustMode) || MODES[1];
  const overrideCount = ACTIONS.filter((action) => automationSettings[action.id] !== null).length;

  const isReadOnlyWorkMode = workMode === 'research' || workMode === 'plan';
  const effectiveRequestedMode: UnifiedPermissionMode = isReadOnlyWorkMode
    ? 'read_only'
    : selectedMode.unifiedMode;

  const effectivePolicy = useMemo(
    () =>
      computeLocalEffectivePolicy({
        runtimeType,
        role: isReadOnlyWorkMode ? 'researcher' : 'builder',
        requestedMode: effectiveRequestedMode,
        isolated,
        capabilities,
      }),
    [runtimeType, isReadOnlyWorkMode, effectiveRequestedMode, isolated, capabilities],
  );

  const unifiedBadge = t(permissionModeLabel(effectivePolicy.effectiveMode));
  const TriggerIcon = effectivePolicy.effectiveMode === 'auto_safe' ? ShieldCheck : Shield;

  return (
    <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
      <Popover.Root open={popoverOpen} onOpenChange={setPopoverOpen}>
        <Popover.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
            aria-label={overrideCount
              ? t('Automation: {mode}, {count} custom rules', { mode: t(selectedMode.label), count: overrideCount })
              : t('Automation: {mode}', { mode: t(selectedMode.label) })}
            title={t(selectedMode.desc)}
          >
            <TriggerIcon
              className={cn(
                'h-3.5 w-3.5 shrink-0',
                effectivePolicy.effectiveMode === 'auto_safe' ? 'text-success' : 'text-muted-foreground',
              )}
            />
            <span>{t(selectedMode.label)}</span>
            <span className="hidden rounded border border-border bg-muted/40 px-1 py-0 text-[10px] text-muted-foreground sm:inline">
              {unifiedBadge}
            </span>
            {overrideCount > 0 && <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />}
            <ChevronDown className="h-3 w-3 opacity-70" />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="start"
            side="top"
            sideOffset={8}
            className="z-50 max-h-[min(80vh,560px)] w-[min(368px,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl outline-none"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">{t('Action permissions')}</span>
                <span className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {unifiedBadge}
                </span>
              </div>

              <div role="radiogroup" aria-label={t('Action permissions')} className="space-y-1.5">
                {MODES.map((mode) => {
                  const selected = activeTrustMode === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => updateTrustMode(mode.id)}
                      className={cn(
                        'flex w-full items-start justify-between gap-2 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-card/50 hover:bg-accent/40',
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                          <span>{t(mode.label)}</span>
                          <span className="rounded border border-border bg-muted/40 px-1 text-[10px] font-normal text-muted-foreground">
                            {t(permissionModeLabel(mode.unifiedMode))}
                          </span>
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                          {t(mode.desc)}
                        </span>
                      </span>
                      {selected && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />}
                    </button>
                  );
                })}
              </div>

              <EffectiveProtectionPanel policy={effectivePolicy} compact />

              <p className="text-[11px] leading-snug text-muted-foreground">
                {t('Applies to Builder workers; Coordinator, Reviewer, Researcher, and QA remain read-only.')}
              </p>

              <div className="border-t border-border pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 w-full justify-start gap-2 px-2 text-xs"
                  onClick={() => {
                    setPopoverOpen(false);
                    setSettingsOpen(true);
                  }}
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  <span>{t('Customize automation')}</span>
                  {overrideCount > 0 && <span className="ml-auto text-muted-foreground">{overrideCount}</span>}
                </Button>
              </div>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      <DialogContent className="min-w-0 sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>{t('Automation settings')}</DialogTitle>
          <DialogDescription>
            {t('Choose exceptions to {mode} mode for your next request. Use the mode default to inherit its behavior.', { mode: t(selectedMode.label) })}
          </DialogDescription>
        </DialogHeader>
        <div className="divide-y divide-border">
          {ACTIONS.map((action) => (
            <div key={action.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
              <div className="min-w-0 flex-1 basis-44">
                <Label htmlFor={action.id}>{t(action.label)}</Label>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t(action.description)}</p>
              </div>
              <select
                id={action.id}
                className="h-9 max-w-full rounded-md border border-input bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={automationSettings[action.id] === null ? 'default' : automationSettings[action.id] ? 'auto' : 'ask'}
                onChange={(event) => setAutomationSettings({ [action.id]: event.target.value === 'default' ? null : event.target.value === 'auto' })}
              >
                <option value="default">{t('Mode default')}</option>
                <option value="auto">{t('Allow automatically')}</option>
                <option value="ask">{t('Ask first')}</option>
              </select>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button
            variant="ghost"
            size="sm"
            disabled={!overrideCount}
            onClick={() => setAutomationSettings({ fileWrite: null, gitCommit: null, packageInstall: null })}
          >
            {t('Reset to mode defaults')}
          </Button>
          <Button size="sm" onClick={() => setSettingsOpen(false)}>{t('Done')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
