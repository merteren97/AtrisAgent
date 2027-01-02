import { useMemo, useState } from 'react';
import { Popover } from 'radix-ui';
import { ArrowRightLeft, Check, Copy, Gauge, RotateCcw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/stores/language-store';
import { chatCheckpoint, recoveryDraft, type ContextEntry } from './chat-context';

export function ChatContextControl({entries,error,prepare,onHandoff,disabled,scopeId}:{
  scopeId?:string;
  entries:readonly ContextEntry[];
  error?:string;
  prepare:(draft:string)=>void;
  onHandoff?:()=>void;
  disabled?:boolean;
}) {
  const {t,locale}=useI18n();
  const [open,setOpen]=useState(false);
  const [copy,setCopy]=useState<'ok'|'error'>();
  const checkpoint=useMemo(()=>chatCheckpoint(entries,error),[entries,error]);
  const {chars,thinkingChars,calls,completed,uncertain,duplicates,readBytes,invalidArgument,large}=checkpoint;
  const draft=recoveryDraft(checkpoint,locale.startsWith('tr'));
  const label=t('Chat context and recovery');
  const size=Intl.NumberFormat(locale,{notation:'compact',maximumFractionDigits:1}).format(chars);
  return <Popover.Root open={open} onOpenChange={value=>{setOpen(value);setCopy(undefined);}}>
    <Popover.Trigger asChild>
      <button data-command-context={scopeId || ''} type="button" title={label} aria-label={label}
        className={`inline-flex h-7 max-w-24 items-center gap-1 rounded-lg px-2 text-[11px] tabular-nums hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary ${invalidArgument||large?'text-warning':'text-muted-foreground'}`}>
        {invalidArgument?<RotateCcw className="size-3.5 shrink-0"/>:<Gauge className="size-3.5 shrink-0"/>}
        <span className="truncate">{invalidArgument?t('Recover'):size}</span>
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content aria-label={label} side="top" align="end" sideOffset={6} collisionPadding={10}
        className="z-50 max-h-[min(75vh,var(--radix-popover-content-available-height))] w-[min(360px,calc(100vw-24px))] space-y-3 overflow-y-auto rounded-xl border bg-popover p-3 text-xs text-popover-foreground shadow-xl">
        <div className="flex items-center justify-between"><strong>{label}</strong><Popover.Close aria-label={t('Close')} className="rounded p-1 hover:bg-muted"><X className="size-4"/></Popover.Close></div>
        <dl className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/30 p-2.5">
          {[[t('Loaded characters'),chars.toLocaleString(locale)],[t('Latest turn calls'),calls],[t('Completed'),completed.length],[t('Verify outcome'),uncertain.length]].map(([key,value])=>
            <div key={key}><dt className="text-muted-foreground">{key}</dt><dd className="font-medium tabular-nums">{value}</dd></div>)}
        </dl>
        <p className="leading-5 text-muted-foreground">{t('Based on loaded messages and tool previews. Provider token usage may differ.')}</p>
        {thinkingChars>0 && <p className="text-muted-foreground tabular-nums">{t('Thoughts')} · {thinkingChars.toLocaleString(locale)}</p>}
        {readBytes>0 && <p>{t('Reported reads')} · {Math.ceil(readBytes/1024)} KiB</p>}
        {duplicates>0 && <p>{t('Repeated read targets')} · {duplicates}</p>}
        {(large||invalidArgument||duplicates>0) && <p className="rounded-lg bg-muted p-2 leading-5">
          {invalidArgument && <strong className="block">{t('Request rejected (400)')}</strong>}
          {t('Check completed work before continuing. Use narrow reads and at most two at once.')}
        </p>}
        <details><summary className="cursor-pointer font-medium">{t('Preview recovery draft')}</summary>
          <p className="mt-2 max-h-[clamp(4rem,calc(68vh-19rem),10rem)] overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-2 leading-5 [overflow-wrap:anywhere]">{draft}</p>
        </details>
        <p className="text-muted-foreground">{t('Review before sending. Copy to continue in a new chat.')}</p>
        <div className="sticky -bottom-3 flex flex-wrap gap-2 bg-popover py-1">
          {onHandoff && (
            <Button
              type="button"
              size="sm"
              className="w-full gap-1.5"
              disabled={disabled}
              onClick={() => { setOpen(false); onHandoff(); }}
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              {t('Hand off to another CLI / account')}
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" onClick={()=>void Promise.resolve().then(()=>navigator.clipboard.writeText(draft)).then(()=>setCopy('ok'),()=>setCopy('error'))}>
            {copy==='ok'?<Check/>:<Copy/>}{t('Copy')}
          </Button>
          <Button type="button" size="sm" variant={onHandoff ? 'secondary' : 'default'} disabled={disabled} onClick={()=>{prepare(draft);setOpen(false);}}>{t('Insert recovery draft')}</Button>
        </div>
        {copy==='error' && <p role="alert">{t('Copy failed')}</p>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
