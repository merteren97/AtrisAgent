import { ArrowDown, ArrowUp, MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useI18n } from '@/stores/language-store';

interface NavigationRowActionsProps {
  name: string;
  onRename?: () => void;
  onDelete: () => void;
  deleteLabel: string;
  renameDisabled?: boolean;
  isPinned?: boolean;
  onTogglePin?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}

/** The parent navigation-row reveals this action for pointer and keyboard users. */
export function NavigationRowActions({
  name,
  onRename,
  onDelete,
  deleteLabel,
  renameDisabled,
  isPinned,
  onTogglePin,
  onMoveUp,
  onMoveDown,
  canMoveUp,
  canMoveDown,
}: NavigationRowActionsProps) {
  const { t } = useI18n();
  const hasLeadingItems = Boolean(onRename || onTogglePin || onMoveUp || onMoveDown);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon" aria-label={t('Actions for {name}', { name })} data-no-drag="true"
          className="navigation-row-action mr-1 h-7 w-7 shrink-0 rounded-md text-sidebar-muted hover:bg-sidebar-accent hover:text-sidebar-foreground">
          <MoreHorizontal className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        {onRename && <DropdownMenuItem disabled={renameDisabled} onSelect={onRename}><Pencil className="h-3.5 w-3.5" />{t('Rename…')}</DropdownMenuItem>}
        {onTogglePin && (
          <DropdownMenuItem onSelect={onTogglePin}>
            {isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
            {isPinned ? t('Unpin workspace') : t('Pin workspace')}
          </DropdownMenuItem>
        )}
        {onMoveUp && (
          <DropdownMenuItem disabled={!canMoveUp} onSelect={onMoveUp}>
            <ArrowUp className="h-3.5 w-3.5" />{t('Move up')}
          </DropdownMenuItem>
        )}
        {onMoveDown && (
          <DropdownMenuItem disabled={!canMoveDown} onSelect={onMoveDown}>
            <ArrowDown className="h-3.5 w-3.5" />{t('Move down')}
          </DropdownMenuItem>
        )}
        {hasLeadingItems && <DropdownMenuSeparator />}
        <DropdownMenuItem variant="destructive" onSelect={onDelete}><Trash2 className="h-3.5 w-3.5" />{deleteLabel}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
