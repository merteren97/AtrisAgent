import { useId, useLayoutEffect, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/stores/language-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import { cliNames, commandsFor, matchCommands, parseSlash, type SlashCommand, type SlashSurface } from '@/lib/slash-commands';

interface Options {
  surface: SlashSurface;
  runtime: string;
  model: string;
  scope: string;
  mission?: string | null;
  value: string;
  setValue: (text:string)=>void;
  input: RefObject<HTMLTextAreaElement|null>;
  attach: ()=>void;
  memory?: ()=>void;
  code?: ()=>void;
  settings?: ()=>void;
}

export function useSlashCommands(options: Options) {
  const { surface, runtime, scope, value, setValue, input } = options;
  const { isTurkish: tr } = useI18n();
  const id = useId();
  const [editing,setEditing] = useState(false);
  const [index,setIndex] = useState(0);
  const [notice,setNotice] = useState('');
  const [position,setPosition] = useState<React.CSSProperties>({});
  const parsed = parseSlash(value);
  const commands = commandsFor(surface,runtime);
  const matches = matchCommands(commands,parsed?.id || '');
  const current = matches.find(item=>item.id===parsed?.id);
  const open = Boolean(editing && parsed?.editing);
  const brand = Object.prototype.hasOwnProperty.call(cliNames,runtime) ? cliNames[runtime] : runtime || 'Atris';
  const close = () => { setEditing(false); setNotice(''); };
  useLayoutEffect(close,[scope,runtime,surface]);
  useLayoutEffect(()=>{
    if (!open || !input.current) return;
    const field = input.current;
    const place = () => {
      const rect = field.getBoundingClientRect();
      const width = Math.min(innerWidth-16,Math.max(300,Math.min(440,rect.width)));
      const above = rect.top > innerHeight-rect.bottom;
      setPosition({width,left:Math.max(8,Math.min(rect.left,innerWidth-width-8)),
        maxHeight:Math.min(340,(above?rect.top:innerHeight-rect.bottom)-16),
        ...(above?{bottom:innerHeight-rect.top+6}:{top:rect.bottom+6})});
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(field);
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    return ()=>{observer.disconnect();window.removeEventListener('resize',place);window.removeEventListener('scroll',place,true);};
  },[open,input]);
  useLayoutEffect(()=>{
    if (open) document.getElementById(id+'-'+index)?.scrollIntoView({block:'nearest'});
  },[open,index,id,value]);

  function edit(text:string) {
    setIndex(0);
    setNotice('');
    setEditing(!!parseSlash(text)?.editing);
  }
  function fill(text:string) {
    setValue(text);
    edit(text);
    input.current?.focus();
  }
  function warn(text:string) { setEditing(false); setNotice(text); return true; }
  function choose(command:SlashCommand) {
    if (command.action==='terminal') return warn(tr?'Bu komut Manual sohbetinin etkileşimli CLI oturumunu gerektirir.':'This command needs an interactive CLI in Manual chat.');
    fill('/'+command.id+' ');
  }

  // Both the send button and Enter pass this gate. Only validated native
  // commands and mission directives may continue to their respective senders.
  function intercept() {
    if (!parsed) return false;
    close();
    if (!current) return warn(tr?'Bilinmeyen komut. Liste için / yazın.':'Unknown command. Type / to browse commands.');
    if (!current.args && parsed.args) return warn(tr?'Bu komut ek metin kabul etmiyor.':'This command takes no arguments.');
    const action = current.action;
    if (action==='native' || action==='directive') return false;
    if (action==='terminal') { choose(current); return true; }
    if (action==='help') { fill('/'); return true; }
    if (action==='template') {
      const review = current.id==='review';
      fill((tr ? (review?'Bu planı incele.':'Bu planı özetle.') : (review?'Review this plan.':'Summarize this plan.'))+' '+parsed.args);
      return true;
    }
    if (action==='status') {
      setValue('');
      return warn([brand,options.model,surface].filter(Boolean).join(' · '));
    }
    const callback = action==='memory' || action==='code' || action==='settings' || action==='attach'
      ? options[action] : undefined;
    if (action==='changes') useRightDockStore.setState({open:true,activeTab:'changes'});
    else if (action==='agents' && surface==='orchestrator') useRightDockStore.getState().openActivity();
    else if (typeof callback==='function') callback();
    else {
      const root = input.current?.closest('[data-command-scope]');
      const selector = action==='agents'?'[data-swarm-trigger]':'[data-command-'+action+']';
      const trigger = action==='context' && options.mission
        ? Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(el=>el.dataset.commandContext===options.mission)
        : root?.querySelector<HTMLButtonElement>(selector);
      if (!trigger || trigger.disabled) return warn(tr?'Bu işlem şu anda kullanılamıyor.':'This action is unavailable in this chat right now.');
      trigger.click();
    }
    setValue('');
    return true;
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    if ((open || notice) && event.key==='Escape') {
      event.preventDefault(); event.stopPropagation(); close(); return true;
    }
    if (!open || !matches.length) return false;
    if (event.key==='ArrowUp' || event.key==='ArrowDown') {
      event.preventDefault();
      setIndex((index+matches.length+(event.key==='ArrowUp'?-1:1))%matches.length);
      return true;
    }
    if (event.key==='Tab' || (event.key==='Enter' && (!current || matches[index]!==current))) {
      event.preventDefault(); choose(matches[index]); return true;
    }
    return false;
  }

  const popup = open ? createPortal(
    <div style={position} className="fixed z-[130] flex flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-xl"
      onMouseDown={event=>event.preventDefault()}>
      <div className="flex items-center justify-between border-b px-3 py-2 text-xs">
        <strong>{brand}</strong><span className="text-muted-foreground">↑ ↓ · Tab · Esc</span>
      </div>
      <div id={id} role="listbox" aria-label={tr?'Komutlar':'Commands'} className="min-h-0 overflow-y-auto overscroll-contain p-1">
        {!matches.length && <div className="p-3 text-xs text-muted-foreground">{tr?'Eşleşen komut yok':'No matching commands'}</div>}
        {matches.map((item,i)=><button key={item.id} id={id+'-'+i} type="button" role="option" tabIndex={-1}
          aria-selected={index===i} onClick={()=>choose(item)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent aria-selected:bg-accent aria-selected:text-accent-foreground">
          <span className="min-w-0 flex-1"><span className="block font-mono font-semibold">/{item.id}</span>
            <span className="block text-muted-foreground">{tr?item.tr:item.en}</span></span>
          <span className={'shrink-0 rounded border px-1.5 py-0.5 text-[10px] '+(item.action==='native'?'border-primary/30 text-primary':'text-muted-foreground')}>
            {item.action==='native'?'CLI → Code':item.action==='terminal'?'Manual CLI':item.action==='directive'?'Mission':item.action==='template'?(tr?'Taslak':'Draft'):'Atris'}
          </span>
        </button>)}
      </div>
    </div>,document.body) : notice ? <div role="status" className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1 break-words">{notice}</span><button type="button" aria-label={tr?'Kapat':'Dismiss'} onClick={close}>×</button>
    </div> : null;
  return {popup, edit, intercept, handleKey, show:()=>fill('/'),
    local:!!parsed && current?.action!=='native' && current?.action!=='directive',
    aria:{'aria-controls':open?id:undefined,'aria-activedescendant':open && matches.length?id+'-'+index:undefined,
      onBlur:()=>setEditing(false)}};
}
