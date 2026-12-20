import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronUp, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t, useLanguageStore } from '@/stores/language-store';

export const CHAT_HISTORY_PAGE_SIZE = 30;

/** Keep the same message and pixel offset when history is prepended. */
export function useChatHistoryScroll(scope?: string) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const alignedTop = useRef(0);
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  const [detached, setDetached] = useState(false);
  const observed = useRef<{ node: HTMLElement; body: HTMLElement; observer: ResizeObserver } | null>(null);

  const align = useCallback(() => {
    const node = viewport.current;
    if (node && following.current && node.scrollHeight - node.clientHeight - node.scrollTop > 0.5) {
      node.scrollTop = node.scrollHeight;
    }
    if (node && following.current) alignedTop.current = node.scrollTop;
  }, []);

  useLayoutEffect(() => {
    following.current = true;
    anchor.current = null;
    setDetached(false);
    return () => {
      observed.current?.observer.disconnect();
      observed.current = null;
    };
  }, [scope]);

  // A viewport may mount after the agent is selected. Align after each commit,
  // then track later changes in markdown, images and the available chat height.
  useLayoutEffect(() => {
    const node = viewport.current;
    const body = content.current;
    if (observed.current?.node !== node || observed.current?.body !== body) {
      observed.current?.observer.disconnect();
      observed.current = null;
      if (!node || !body) return;
      const observer = new ResizeObserver(align);
      observer.observe(node);
      observer.observe(body);
      observed.current = { node, body, observer };
    }
    const saved = anchor.current;
    if (saved && node) {
      anchor.current = null;
      if (node.contains(saved.element)) node.scrollTop += saved.element.getBoundingClientRect().top - saved.top;
    }
    align();
  });

  const preservePosition = useCallback(() => {
    const node = viewport.current;
    if (!node || !content.current) return;
    const top = node.getBoundingClientRect().top;
    const element = Array.from(content.current.querySelectorAll<HTMLElement>('[data-chat-message]'))
      .find(message => message.getBoundingClientRect().bottom > top);
    if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
    following.current = false;
    setDetached(true);
  }, []);

  const onScroll = useCallback(() => {
    const node = viewport.current;
    if (!node) return;
    // Scroll events from the previous alignment may arrive after a resize, before
    // ResizeObserver runs. Only upward movement can detach a following reader.
    if (following.current && node.scrollTop >= alignedTop.current - 0.5) {
      align();
      return;
    }
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64;
    setDetached(!following.current);
    if (following.current) alignedTop.current = node.scrollTop;
  }, [align]);
  const jumpToLatest = useCallback(() => {
    anchor.current = null;
    following.current = true;
    setDetached(false);
    align();
  }, [align]);
  return { viewport, content, following, detached, onScroll, preservePosition, jumpToLatest };
}

export function LoadOlderMessages({ onLoad, loading, error, remaining }: { remaining?: number; onLoad: () => void; loading?: boolean; error?: boolean }) {
  useLanguageStore(state => state.language);
  return <div className="flex flex-col items-center gap-2">
    <Button type="button" size="sm" variant="outline" className="h-8 rounded-full text-xs" aria-disabled={loading || undefined} onClick={() => { if (!loading) onLoad(); }}>
      {loading ? <Loader2 aria-hidden="true" className="animate-spin" /> : <ChevronUp aria-hidden="true" />}
      {t(loading ? 'Loading older messages…' : 'Show older messages')}
    </Button>
    {remaining !== undefined && <span className="text-[11px] tabular-nums text-muted-foreground">{t('{count} earlier messages', { count: remaining })}</span>}
    {error && <p role="alert" className="text-center text-xs text-destructive">{t('Older messages could not be loaded. Try again.')}</p>}
  </div>;
}

export function LatestMessagesButton({ onClick }: { onClick: () => void }) {
  useLanguageStore(state => state.language);
  return <Button type="button" variant="secondary" size="sm" className="h-8 rounded-full border border-border/80 bg-card px-3 text-xs shadow-sm" onClick={onClick}>
    <ArrowDown aria-hidden="true" />{t('Latest messages')}
  </Button>;
}
