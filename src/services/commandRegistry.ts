import type { useRundownStore } from '../stores/rundown';
import { toggleLibraryCollapsed } from '../composables/usePanelLayout';
import { pressFavorite, toggleGraphicsBar } from '../composables/graphicsBarControl';
import { lowerAllFromAir } from '../composables/graphicsAirActions';

export type ShortcutScope =
  | 'global'
  | 'rundown'
  | 'library'
  | 'trimmer'
  | 'text-input'
  | 'command-palette'
  | 'modal';

export interface SelectionSnapshot {
  selectedItemIds: string[];
  primarySelectedId: string | null;
}

export interface TrimmerCommandContext {
  itemId?: string;
  playheadMs: number;
  inMs: number;
  outMs: number;
  isDirty: boolean;
  onShuttle?: (direction: -1 | 0 | 1) => void;
  onStepFrame?: (delta: number) => void;
  onSetIn?: () => void;
  onSetOut?: () => void;
  onClearIn?: () => void;
  onClearOut?: () => void;
  onNudge?: (boundary: 'in' | 'out', deltaFrames: number) => void;
  onSave?: () => void;
  onRevert?: () => void;
  onClose?: () => void;
}

export type LibraryInsertResult = {
  insertedIds: string[];
  skippedIds: string[];
  errors: string[];
};

export interface LibraryCommandContext {
  getSelectedAssetIds(): string[];
  getVisibleAssetIds(): string[];
  selectPrevious(): void;
  selectNext(): void;
  selectFirst(): void;
  selectLast(): void;
  extendSelection(delta: -1 | 1): void;
  appendSelectedToPlaylist(): Promise<LibraryInsertResult>;
  insertSelectedAfter(rundownItemId: string | null): Promise<LibraryInsertResult>;
  selectPage?(delta: -1 | 1, pageSize?: number): void;
  renameSelected?(): void;
  trashSelected?(): void;
  getSelectedFolderId?(): string | null;
  hasSelection?(): boolean;
}

export interface CommandContext {
  scope: ShortcutScope;
  originScope?: ShortcutScope;
  rundown: ReturnType<typeof useRundownStore>;
  selection: SelectionSnapshot;
  library?: LibraryCommandContext | null;
  activeModal: string | null;
  trimmer: TrimmerCommandContext | null;
  requireTakeConfirmation?: boolean;
  /// Set by a caller that has ALREADY obtained operator confirmation for this
  /// invocation (e.g. the command palette), so the registry does not ask twice.
  confirmed?: boolean;
}

export type CommandConfirmationHandler = (cmd: CommandDefinition, ctx: CommandContext) => Promise<boolean>;

/// Default confirmation: native Tauri dialog (AGENTS.md §5 forbids browser
/// confirm()). Fails CLOSED -- if the dialog cannot be shown the destructive
/// command does not run.
const defaultConfirmationHandler: CommandConfirmationHandler = async (cmd) => {
  try {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return await ask(`${cmd.label}?`, {
      title: 'Confirm Command',
      kind: 'warning',
      okLabel: 'Confirm',
      cancelLabel: 'Cancel'
    });
  } catch (error) {
    console.error('[CommandRegistry] confirmation dialog unavailable; refusing destructive command', cmd.id, error);
    return false;
  }
};

export type CommandCategory =
  | 'Rundown'
  | 'Library'
  | 'Trimmer'
  | 'Global'
  | 'View'
  | 'System';

export type CommandSafety = 'safe' | 'destructive' | 'playback';

export interface CommandDefinition {
  id: string;
  label: string;
  scopes: ShortcutScope[];
  category: CommandCategory;
  safety: CommandSafety;
  paletteVisible: boolean;
  defaultShortcut?: string;
  description?: string;
  destructive?: boolean;
  requiresConfirmation?: boolean;
  isVisible: (ctx: CommandContext) => boolean;
  isEnabled: (ctx: CommandContext) => boolean;
  disabledReason?: (ctx: CommandContext) => string | undefined;
  execute: (ctx: CommandContext) => Promise<void> | void;
}

class CommandRegistry {
  private commands = new Map<string, CommandDefinition>();
  private confirmationHandler: CommandConfirmationHandler = defaultConfirmationHandler;

  /// Override how destructive commands are confirmed (tests, custom UI).
  public setConfirmationHandler(handler: CommandConfirmationHandler | null): void {
    this.confirmationHandler = handler ?? defaultConfirmationHandler;
  }

  public register(command: CommandDefinition): void {
    this.commands.set(command.id, command);
  }

  public unregister(id: string): void {
    this.commands.delete(id);
  }

  public get(id: string): CommandDefinition | undefined {
    return this.commands.get(id);
  }

  public getAll(): CommandDefinition[] {
    return Array.from(this.commands.values());
  }

  public getForScope(scope: ShortcutScope, ctx: CommandContext): CommandDefinition[] {
    return this.getAll().filter(
      (cmd) => cmd.scopes.includes(scope) && cmd.isVisible(ctx)
    );
  }

  public async execute(id: string, ctx: CommandContext): Promise<boolean> {
    const cmd = this.commands.get(id);
    if (!cmd) return false;
    if (!cmd.isEnabled(ctx)) return false;
    // Audit T1-11: `requiresConfirmation` was declared on destructive
    // commands but only the palette honoured it; Delete/Backspace and
    // Ctrl+X ran them unprompted. Enforce it here for every entry point.
    if (cmd.requiresConfirmation && !ctx.confirmed) {
      const confirmed = await this.confirmationHandler(cmd, ctx);
      if (!confirmed) return false;
    }
    await cmd.execute(ctx);
    return true;
  }
}

export const commandRegistry = new CommandRegistry();

// ── Default Broadcast Command Registrations ──────────────────────────────────

commandRegistry.register({
  id: 'rundown.selectPrevious',
  label: 'Select Previous Item',
  scopes: ['rundown'],
  defaultShortcut: 'Up',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.rundown.activeItems.length > 0,
  execute: (ctx) => {
    ctx.rundown.moveSelectionDelta(-1);
  }
});

commandRegistry.register({
  id: 'rundown.selectNext',
  label: 'Select Next Item',
  scopes: ['rundown'],
  defaultShortcut: 'Down',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.rundown.activeItems.length > 0,
  execute: (ctx) => {
    ctx.rundown.moveSelectionDelta(1);
  }
});

commandRegistry.register({
  id: 'rundown.selectFirst',
  label: 'Select First Item',
  scopes: ['rundown'],
  defaultShortcut: 'Home',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.rundown.activeItems.length > 0,
  execute: (ctx) => {
    const first = ctx.rundown.activeItems[0];
    if (first) ctx.rundown.selectedItemId = first.id;
  }
});

commandRegistry.register({
  id: 'rundown.selectLast',
  label: 'Select Last Item',
  scopes: ['rundown'],
  defaultShortcut: 'End',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.rundown.activeItems.length > 0,
  execute: (ctx) => {
    const last = ctx.rundown.activeItems[ctx.rundown.activeItems.length - 1];
    if (last) ctx.rundown.selectedItemId = last.id;
  }
});

commandRegistry.register({
  id: 'rundown.deleteSelected',
  label: 'Delete Selected Item(s)',
  scopes: ['rundown'],
  defaultShortcut: 'Delete',
  category: 'Rundown',
  safety: 'destructive',
  paletteVisible: true,
  destructive: true,
  requiresConfirmation: true,
  isVisible: () => true,
  isEnabled: (ctx) => !ctx.rundown.isRundownLocked && (ctx.selection.selectedItemIds.length > 0 || !!ctx.selection.primarySelectedId),
  execute: (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    const ids = ctx.selection.selectedItemIds.length > 0 
      ? ctx.selection.selectedItemIds 
      : (ctx.selection.primarySelectedId ? [ctx.selection.primarySelectedId] : []);
    ctx.rundown.removeItems(ids);
  }
});

commandRegistry.register({
  id: 'rundown.copySelected',
  label: 'Copy Selected Item(s)',
  scopes: ['rundown'],
  defaultShortcut: 'Ctrl/Cmd+C',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.selection.selectedItemIds.length > 0 || !!ctx.selection.primarySelectedId,
  execute: (ctx) => {
    ctx.rundown.copySelectionToClipboard();
  }
});

commandRegistry.register({
  id: 'rundown.cutSelected',
  label: 'Cut Selected Item(s)',
  scopes: ['rundown'],
  defaultShortcut: 'Ctrl/Cmd+X',
  category: 'Rundown',
  safety: 'destructive',
  paletteVisible: true,
  destructive: true,
  requiresConfirmation: true,
  isVisible: () => true,
  isEnabled: (ctx) => !ctx.rundown.isRundownLocked && (ctx.selection.selectedItemIds.length > 0 || !!ctx.selection.primarySelectedId),
  execute: (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    ctx.rundown.cutSelectionToClipboard();
  }
});

commandRegistry.register({
  id: 'rundown.pasteAfterSelected',
  label: 'Paste After Selection',
  scopes: ['rundown'],
  defaultShortcut: 'Ctrl/Cmd+V',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => !ctx.rundown.isRundownLocked && ctx.rundown.canPasteClipboard(),
  disabledReason: (ctx) => (ctx.rundown.isRundownLocked ? 'Rundown is locked' : (ctx.rundown.canPasteClipboard() ? undefined : 'Nothing in clipboard to paste')),
  execute: (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    ctx.rundown.pasteClipboardAfterSelection();
  }
});

commandRegistry.register({
  id: 'rundown.duplicateSelected',
  label: 'Duplicate Selected Item(s)',
  scopes: ['rundown'],
  defaultShortcut: 'Ctrl/Cmd+D',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => !ctx.rundown.isRundownLocked && (!!ctx.selection.primarySelectedId || ctx.selection.selectedItemIds.length > 0),
  execute: (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    if (ctx.selection.primarySelectedId) {
      ctx.rundown.duplicateItem(ctx.selection.primarySelectedId);
    }
  }
});

commandRegistry.register({
  id: 'rundown.undo',
  label: 'Undo Rundown Action',
  scopes: ['rundown', 'global'],
  defaultShortcut: 'Ctrl/Cmd+Z',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.rundown.canUndo,
  execute: (ctx) => {
    ctx.rundown.undo();
  }
});

commandRegistry.register({
  id: 'rundown.redo',
  label: 'Redo Rundown Action',
  scopes: ['rundown', 'global'],
  defaultShortcut: 'Ctrl/Cmd+Shift+Z',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => ctx.rundown.canRedo,
  execute: (ctx) => {
    ctx.rundown.redo();
  }
});

commandRegistry.register({
  id: 'rundown.moveCurrentUp',
  label: 'Move Current Item Up',
  scopes: ['rundown'],
  defaultShortcut: 'Ctrl/Cmd+Up',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => {
    if (ctx.rundown.isRundownLocked || ctx.scope !== 'rundown' || !ctx.selection.primarySelectedId) return false;
    const idx = ctx.rundown.activeItems.findIndex(i => i.id === ctx.selection.primarySelectedId);
    return idx > 0;
  },
  execute: (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    const currentId = ctx.selection.primarySelectedId;
    if (!currentId) return;
    const activeItems = ctx.rundown.activeItems;
    const idx = activeItems.findIndex(i => i.id === currentId);
    if (idx <= 0) return;
    const targetItem = activeItems[idx - 1];
    if (!targetItem) return;
    ctx.rundown.moveRundownItems({
      itemIds: [currentId],
      target: { kind: 'before', targetItemId: targetItem.id }
    });
  }
});

commandRegistry.register({
  id: 'rundown.moveCurrentDown',
  label: 'Move Current Item Down',
  scopes: ['rundown'],
  defaultShortcut: 'Ctrl/Cmd+Down',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => {
    if (ctx.rundown.isRundownLocked || ctx.scope !== 'rundown' || !ctx.selection.primarySelectedId) return false;
    const idx = ctx.rundown.activeItems.findIndex(i => i.id === ctx.selection.primarySelectedId);
    return idx >= 0 && idx < ctx.rundown.activeItems.length - 1;
  },
  execute: (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    const currentId = ctx.selection.primarySelectedId;
    if (!currentId) return;
    const activeItems = ctx.rundown.activeItems;
    const idx = activeItems.findIndex(i => i.id === currentId);
    if (idx < 0 || idx >= activeItems.length - 1) return;
    const targetItem = activeItems[idx + 1];
    if (!targetItem) return;
    ctx.rundown.moveRundownItems({
      itemIds: [currentId],
      target: { kind: 'after', targetItemId: targetItem.id }
    });
  }
});

commandRegistry.register({
  id: 'library.selectPrevious',
  label: 'Select Previous Library Asset',
  scopes: ['library'],
  defaultShortcut: 'Up',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.selectPrevious();
  }
});

commandRegistry.register({
  id: 'library.selectNext',
  label: 'Select Next Library Asset',
  scopes: ['library'],
  defaultShortcut: 'Down',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.selectNext();
  }
});

commandRegistry.register({
  id: 'library.selectFirst',
  label: 'Select First Library Asset',
  scopes: ['library'],
  defaultShortcut: 'Home',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.selectFirst();
  }
});

commandRegistry.register({
  id: 'library.selectLast',
  label: 'Select Last Library Asset',
  scopes: ['library'],
  defaultShortcut: 'End',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.selectLast();
  }
});

commandRegistry.register({
  id: 'library.extendSelectionPrevious',
  label: 'Extend Library Selection Previous',
  scopes: ['library'],
  defaultShortcut: 'Shift+Up',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.extendSelection(-1);
  }
});

commandRegistry.register({
  id: 'library.extendSelectionNext',
  label: 'Extend Library Selection Next',
  scopes: ['library'],
  defaultShortcut: 'Shift+Down',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.extendSelection(1);
  }
});

commandRegistry.register({
  id: 'library.selectPageUp',
  label: 'Scroll Library Page Up',
  scopes: ['library'],
  defaultShortcut: 'PageUp',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.selectPage?.(-1);
  }
});

commandRegistry.register({
  id: 'library.selectPageDown',
  label: 'Scroll Library Page Down',
  scopes: ['library'],
  defaultShortcut: 'PageDown',
  category: 'Library',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => (ctx.originScope ?? ctx.scope) === 'library' && !!ctx.library,
  execute: (ctx) => {
    ctx.library?.selectPage?.(1);
  }
});

commandRegistry.register({
  id: 'library.renameSelected',
  label: 'Rename Selected Library Item',
  scopes: ['library'],
  defaultShortcut: 'F2',
  category: 'Library',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => {
    if ((ctx.originScope ?? ctx.scope) !== 'library' || !ctx.library) return false;
    if (ctx.library.hasSelection) return ctx.library.hasSelection();
    return ctx.library.getSelectedAssetIds().length > 0 || !!ctx.library.getSelectedFolderId?.();
  },
  execute: (ctx) => {
    ctx.library?.renameSelected?.();
  }
});

commandRegistry.register({
  id: 'library.trashSelected',
  label: 'Move Selected Item to Recycle Bin',
  scopes: ['library'],
  defaultShortcut: 'Delete',
  category: 'Library',
  safety: 'destructive',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => {
    if ((ctx.originScope ?? ctx.scope) !== 'library' || !ctx.library) return false;
    if (ctx.library.hasSelection) return ctx.library.hasSelection();
    return ctx.library.getSelectedAssetIds().length > 0 || !!ctx.library.getSelectedFolderId?.();
  },
  execute: (ctx) => {
    ctx.library?.trashSelected?.();
  }
});

commandRegistry.register({
  id: 'library.appendSelected',
  label: 'Append Library Selection to Active Rundown',
  scopes: ['library'],
  defaultShortcut: 'F8',
  category: 'Library',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => !ctx.rundown.isRundownLocked && (ctx.scope === 'library' || ctx.originScope === 'library') && !!ctx.library && ctx.library.getSelectedAssetIds().length > 0,
  disabledReason: (ctx) => (
    ctx.rundown.isRundownLocked
      ? 'Rundown is locked'
      : ((ctx.scope !== 'library' && ctx.originScope !== 'library')
        ? 'Library surface is not active'
        : (!ctx.library || ctx.library.getSelectedAssetIds().length === 0 ? 'No library asset selected' : undefined))
  ),
  execute: async (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    if (ctx.library) {
      await ctx.library.appendSelectedToPlaylist();
    }
  }
});

commandRegistry.register({
  id: 'library.insertSelected',
  label: 'Insert Library Selection After Rundown Selection',
  scopes: ['library'],
  defaultShortcut: 'Shift+F8',
  category: 'Library',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => !ctx.rundown.isRundownLocked && (ctx.scope === 'library' || ctx.originScope === 'library') && !!ctx.library && ctx.library.getSelectedAssetIds().length > 0,
  disabledReason: (ctx) => (
    ctx.rundown.isRundownLocked
      ? 'Rundown is locked'
      : ((ctx.scope !== 'library' && ctx.originScope !== 'library')
        ? 'Library surface is not active'
        : (!ctx.library || ctx.library.getSelectedAssetIds().length === 0 ? 'No library asset selected' : undefined))
  ),
  execute: async (ctx) => {
    if (ctx.rundown.isRundownLocked) return;
    if (ctx.library) {
      await ctx.library.insertSelectedAfter(ctx.selection.primarySelectedId);
    }
  }
});

commandRegistry.register({
  id: 'trimmer.shuttleReverse',
  label: 'Shuttle Reverse (J)',
  scopes: ['trimmer'],
  defaultShortcut: 'J',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onShuttle?.(-1);
  }
});

commandRegistry.register({
  id: 'trimmer.shuttlePause',
  label: 'Shuttle Pause (K)',
  scopes: ['trimmer'],
  defaultShortcut: 'K',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onShuttle?.(0);
  }
});

commandRegistry.register({
  id: 'trimmer.shuttleForward',
  label: 'Shuttle Forward (L)',
  scopes: ['trimmer'],
  defaultShortcut: 'L',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onShuttle?.(1);
  }
});

commandRegistry.register({
  id: 'trimmer.stepBackward',
  label: 'Step Frame Backward ( , )',
  scopes: ['trimmer'],
  defaultShortcut: ',',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onStepFrame?.(-1);
  }
});

commandRegistry.register({
  id: 'trimmer.stepForward',
  label: 'Step Frame Forward ( . )',
  scopes: ['trimmer'],
  defaultShortcut: '.',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onStepFrame?.(1);
  }
});

commandRegistry.register({
  id: 'trimmer.setInPoint',
  label: 'Set In Point (I)',
  scopes: ['trimmer'],
  defaultShortcut: 'I',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onSetIn?.();
  }
});

commandRegistry.register({
  id: 'trimmer.setOutPoint',
  label: 'Set Out Point (O)',
  scopes: ['trimmer'],
  defaultShortcut: 'O',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onSetOut?.();
  }
});

commandRegistry.register({
  id: 'trimmer.clearInPoint',
  label: 'Clear In Point (Shift+I)',
  scopes: ['trimmer'],
  defaultShortcut: 'Shift+I',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onClearIn?.();
  }
});

commandRegistry.register({
  id: 'trimmer.clearOutPoint',
  label: 'Clear Out Point (Shift+O)',
  scopes: ['trimmer'],
  defaultShortcut: 'Shift+O',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer,
  execute: (ctx) => {
    ctx.trimmer?.onClearOut?.();
  }
});

commandRegistry.register({
  id: 'trimmer.save',
  label: 'Save Trim Edits',
  scopes: ['trimmer'],
  defaultShortcut: 'Ctrl+Enter',
  category: 'Trimmer',
  safety: 'safe',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.trimmer && ctx.trimmer.isDirty,
  execute: (ctx) => {
    ctx.trimmer?.onSave?.();
  }
});

/**
 * Round 3 §5.4 — the playlist file actions get keys.
 *
 * They are the three things the operator does constantly that had no shortcut
 * at all, so they cost a mouse trip to the header every time. Each one only
 * dispatches an event; `RundownList` owns the dialogs and the store writes, so
 * the registry stays free of file I/O and these are safe in any non-text
 * scope. The router returns early on text inputs, which is what keeps Ctrl+S
 * out of a rename field.
 *
 * Delete deliberately has no key. It is the one destructive action here, and
 * §5.2's whole point is that the operator should be looking at the target.
 */
const dispatchPlaylistFileAction = (action: 'save' | 'load' | 'append') => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('playout:playlist-file', { detail: { action } }));
};

commandRegistry.register({
  id: 'playlist.save',
  label: 'Save Playlist…',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl/Cmd+S',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: () => true,
  execute: () => dispatchPlaylistFileAction('save')
});

commandRegistry.register({
  id: 'playlist.load',
  label: 'Load Playlist…',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl/Cmd+O',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: () => true,
  execute: () => dispatchPlaylistFileAction('load')
});

commandRegistry.register({
  id: 'playlist.append',
  label: 'Append Playlist…',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl/Cmd+Shift+O',
  category: 'Rundown',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: () => true,
  execute: () => dispatchPlaylistFileAction('append')
});

commandRegistry.register({
  id: 'view.toggleLibrary',
  label: 'Collapse / Expand Library',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl/Cmd+B',
  category: 'View',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: () => true,
  execute: () => toggleLibraryCollapsed()
});

commandRegistry.register({
  id: 'global.inspectSelected',
  label: 'Inspect Clip Metadata & QC',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl/Cmd+I',
  category: 'View',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: (ctx) => !!ctx.selection.primarySelectedId || !!ctx.library?.getSelectedAssetIds().length,
  execute: () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('playout:open-inspector'));
    }
  }
});

commandRegistry.register({
  id: 'graphics.toggleBar',
  label: 'Open / Close Graphics Bar',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl+G',
  category: 'View',
  safety: 'safe',
  paletteVisible: true,
  isVisible: () => true,
  isEnabled: () => true,
  execute: () => toggleGraphicsBar()
});

// Not in the palette: it runs a command with Enter, and Enter never takes.
for (const number of [1, 2, 3, 4] as const) {
  commandRegistry.register({
    id: `graphics.favorite${number}`,
    label: `Arm / Take Favourite Graphic ${number}`,
    scopes: ['rundown', 'library', 'global'],
    defaultShortcut: `Ctrl+${number}`,
    category: 'Global',
    safety: 'playback',
    paletteVisible: false,
    isVisible: () => true,
    isEnabled: () => true,
    execute: () => pressFavorite(number)
  });
}

commandRegistry.register({
  id: 'graphics.allDown',
  label: 'Take Off All Graphics of the Bar',
  scopes: ['rundown', 'library', 'global'],
  defaultShortcut: 'Ctrl+0',
  category: 'Global',
  safety: 'playback',
  paletteVisible: false,
  isVisible: () => true,
  isEnabled: () => true,
  execute: () => lowerAllFromAir()
});
