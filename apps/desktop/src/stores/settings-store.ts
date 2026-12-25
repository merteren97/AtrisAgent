import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { AGENT_ROLES, type AgentRole } from '@atris-agent-code/domain';
import { DEFAULT_TEAM_TEMPLATE_ID, normalizeStoredTeamTemplateId } from '@/lib/team-template-utils';
import { normalizeColorPalette, type ColorPalette } from '@/lib/theme-palettes';
import {
  clampChatFontSize,
  clampChatWidthPx,
  DEFAULT_CHAT_DISPLAY_PREFERENCES,
  normalizeChatFontFamily,
  normalizeChatLineHeight,
  normalizeChatTextTone,
  normalizeChatWidthPreset,
  normalizeHexColor,
  presetForWidthPx,
  widthPxForPreset,
  type ChatDisplayPreferences,
  type ChatFontFamily,
  type ChatLineHeight,
  type ChatTextTone,
  type ChatWidthPreset,
} from '@/lib/chat-display';

export type AppView = 'chat' | 'dashboard' | 'settings' | 'agents' | 'accounts' | 'integrations';
export type TrustMode = 'Review Driven' | 'Balanced' | 'Autonomous' | 'Candidate';
export type InspectorTab = 'plan' | 'board' | 'agents' | 'context' | 'changes' | 'checks' | 'memory' | 'artifacts' | 'activity';
export type CloseBehavior = 'quit' | 'tray';
export type UpdateBehavior = 'notify' | 'automatic';
export type TimelineDetailMode = 'summary' | 'activity' | 'telemetry';
export type AgentProfileSelections = Partial<Record<AgentRole, string>>;

export function normalizeAgentProfileSelections(value: unknown): AgentProfileSelections {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const selections: AgentProfileSelections = {};
  for (const role of AGENT_ROLES) {
    const profileId = record[role];
    if (typeof profileId === 'string' && profileId.trim()) selections[role] = profileId.trim();
  }
  return selections;
}

interface SettingsState {
  hasSeenOnboarding: boolean;
  telemetryOptIn: boolean;
  devMode: boolean;
  activeView: AppView;
  selectedRole: string;
  /** Stable ModelDescriptor.catalogId. Empty means "let the scheduler resolve it". */
  selectedModel: string;
  /** Canonical lowercase reasoning value understood by runtime adapters. */
  reasoningLevel: string;
  teamTemplate: string;
  /** Optional explicit named profile per fixed role; omitted roles use defaults. */
  agentProfileIds: AgentProfileSelections;
  trustMode: TrustMode;
  closeBehavior: CloseBehavior;
  updateBehavior: UpdateBehavior;
  timelineDetailMode: TimelineDetailMode;
  automationSettings: {
    fileWrite: boolean | null;
    gitCommit: boolean | null;
    packageInstall: boolean | null;
  };
  sidebarCollapsed: boolean;
  colorPalette: ColorPalette;
  chatWidthPreset: ChatWidthPreset;
  chatWidthPx: number;
  alignComposerWithChat: boolean;
  chatFontSize: number;
  chatLineHeight: ChatLineHeight;
  chatFontFamily: ChatFontFamily;
  chatTextTone: ChatTextTone;
  chatCustomTextColorDark: string | null;
  chatCustomTextColorLight: string | null;
  sidebarWidth: number;
  inspectorCollapsed: boolean;
  inspectorWidth: number;
  inspectorExpanded: boolean;
  inspectorTab: InspectorTab;
  commandPaletteOpen: boolean;
  setHasSeenOnboarding: (value: boolean) => void;
  setTelemetryOptIn: (value: boolean) => void;
  toggleDevMode: () => void;
  setActiveView: (view: AppView) => void;
  setSelectedRole: (role: string) => void;
  setSelectedModel: (modelCatalogId: string) => void;
  setReasoningLevel: (level: string) => void;
  setTeamTemplate: (template: string) => void;
  setAgentProfileId: (role: AgentRole, profileId?: string | null) => void;
  setTrustMode: (mode: TrustMode) => void;
  setCloseBehavior: (behavior: CloseBehavior) => void;
  setUpdateBehavior: (behavior: UpdateBehavior) => void;
  setTimelineDetailMode: (mode: TimelineDetailMode) => void;
  setAutomationSettings: (settings: Partial<SettingsState['automationSettings']>) => void;
  toggleSidebar: () => void;
  setColorPalette: (palette: ColorPalette) => void;
  setChatWidthPreset: (preset: ChatWidthPreset) => void;
  setChatWidthPx: (widthPx: number) => void;
  setAlignComposerWithChat: (align: boolean) => void;
  setChatFontSize: (sizePx: number) => void;
  setChatLineHeight: (lineHeight: ChatLineHeight) => void;
  setChatFontFamily: (family: ChatFontFamily) => void;
  setChatTextTone: (tone: ChatTextTone) => void;
  setChatCustomTextColor: (mode: 'light' | 'dark', color: string | null) => void;
  resetChatDisplay: () => void;
  setSidebarWidth: (width: number) => void;
  toggleInspector: () => void;
  openInspector: (tab?: InspectorTab) => void;
  setInspectorWidth: (width: number) => void;
  toggleInspectorExpanded: () => void;
  setInspectorExpanded: (expanded: boolean) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setCommandPaletteOpen: (open: boolean) => void;
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      hasSeenOnboarding: false,
      telemetryOptIn: false,
      devMode: false,
      activeView: 'chat',
      selectedRole: 'Orchestrator',
      selectedModel: '',
      reasoningLevel: 'medium',
      teamTemplate: DEFAULT_TEAM_TEMPLATE_ID,
      agentProfileIds: {},
      trustMode: 'Balanced',
      closeBehavior: 'quit',
      updateBehavior: 'notify',
      timelineDetailMode: 'summary',
      automationSettings: {
        fileWrite: null,
        gitCommit: null,
        packageInstall: null,
      },
      sidebarCollapsed: true,
      colorPalette: 'graphite',
      ...DEFAULT_CHAT_DISPLAY_PREFERENCES,
      sidebarWidth: 272,
      inspectorCollapsed: true,
      inspectorWidth: 320,
      inspectorExpanded: false,
      inspectorTab: 'plan',
      commandPaletteOpen: false,
      setHasSeenOnboarding: (value) => set({ hasSeenOnboarding: value }),
      setTelemetryOptIn: (value) => set({ telemetryOptIn: value }),
      toggleDevMode: () => set((state) => ({ devMode: !state.devMode })),
      setActiveView: (view) => set({ activeView: view }),
      setSelectedRole: (role) => set({ selectedRole: role }),
      setSelectedModel: (model) => set({ selectedModel: model }),
      setReasoningLevel: (level) => set({ reasoningLevel: level.toLowerCase() }),
      setTeamTemplate: (template) => set({ teamTemplate: normalizeStoredTeamTemplateId(template) }),
      setAgentProfileId: (role, profileId) => set((state) => {
        const next = { ...state.agentProfileIds };
        const normalized = profileId?.trim();
        if (normalized) next[role] = normalized;
        else delete next[role];
        return { agentProfileIds: next };
      }),
      setTrustMode: (mode) => set({ trustMode: mode }),
      setCloseBehavior: (behavior) => set({ closeBehavior: behavior }),
      setUpdateBehavior: (behavior) => set({ updateBehavior: behavior }),
      setTimelineDetailMode: (timelineDetailMode) => set({ timelineDetailMode }),
      setAutomationSettings: (settings) =>
        set((state) => ({ automationSettings: { ...state.automationSettings, ...settings } })),
      toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setColorPalette: (palette) => set({ colorPalette: normalizeColorPalette(palette) }),
      setChatWidthPreset: (preset) => set((state) => {
        const normalized = normalizeChatWidthPreset(preset);
        return {
          chatWidthPreset: normalized,
          chatWidthPx: widthPxForPreset(normalized, state.chatWidthPx),
        };
      }),
      setChatWidthPx: (widthPx) => set(() => {
        const clamped = clampChatWidthPx(widthPx);
        return {
          chatWidthPx: clamped,
          chatWidthPreset: presetForWidthPx(clamped),
        };
      }),
      setAlignComposerWithChat: (align) => set({ alignComposerWithChat: Boolean(align) }),
      setChatFontSize: (sizePx) => set({ chatFontSize: clampChatFontSize(sizePx) }),
      setChatLineHeight: (lineHeight) => set({ chatLineHeight: normalizeChatLineHeight(lineHeight) }),
      setChatFontFamily: (family) => set({ chatFontFamily: normalizeChatFontFamily(family) }),
      setChatTextTone: (tone) => set({ chatTextTone: normalizeChatTextTone(tone) }),
      setChatCustomTextColor: (mode, color) => set(() => {
        const normalized = color === null ? null : normalizeHexColor(color);
        return mode === 'dark'
          ? { chatCustomTextColorDark: normalized }
          : { chatCustomTextColorLight: normalized };
      }),
      resetChatDisplay: () => set({ ...DEFAULT_CHAT_DISPLAY_PREFERENCES }),
      setSidebarWidth: (width) => set({ sidebarWidth: width }),
      toggleInspector: () => set((state) => ({
        inspectorCollapsed: !state.inspectorCollapsed,
        inspectorExpanded: state.inspectorCollapsed ? state.inspectorExpanded : false,
      })),
      openInspector: (tab) => set((state) => ({ inspectorCollapsed: false, inspectorTab: tab || state.inspectorTab })),
      setInspectorWidth: (width) => set({ inspectorWidth: width }),
      toggleInspectorExpanded: () => set((state) => ({
        inspectorCollapsed: false,
        inspectorExpanded: !state.inspectorExpanded,
      })),
      setInspectorExpanded: (expanded) => set({ inspectorCollapsed: false, inspectorExpanded: expanded }),
      setInspectorTab: (tab) => set({ inspectorTab: tab }),
      setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
    }),
    {
      name: 'atris-settings-storage',
      version: 15,
      merge: (persistedState, currentState) => {
        const merged = { ...currentState, ...(persistedState as Partial<SettingsState>) };
        const validViews: AppView[] = ['chat', 'dashboard', 'settings', 'agents', 'accounts', 'integrations'];
        if (!validViews.includes(merged.activeView)) merged.activeView = 'chat';
        merged.chatWidthPreset = normalizeChatWidthPreset(merged.chatWidthPreset);
        merged.chatWidthPx = widthPxForPreset(merged.chatWidthPreset, merged.chatWidthPx);
        merged.alignComposerWithChat = typeof merged.alignComposerWithChat === 'boolean'
          ? merged.alignComposerWithChat
          : DEFAULT_CHAT_DISPLAY_PREFERENCES.alignComposerWithChat;
        merged.chatFontSize = clampChatFontSize(merged.chatFontSize);
        merged.chatLineHeight = normalizeChatLineHeight(merged.chatLineHeight);
        merged.chatFontFamily = normalizeChatFontFamily(merged.chatFontFamily);
        merged.chatTextTone = normalizeChatTextTone(merged.chatTextTone);
        merged.chatCustomTextColorDark = normalizeHexColor(merged.chatCustomTextColorDark);
        merged.chatCustomTextColorLight = normalizeHexColor(merged.chatCustomTextColorLight);
        return merged;
      },
      migrate: (persistedState, version) => {
        const state = (persistedState || {}) as Partial<SettingsState & ChatDisplayPreferences> & { activeView?: string };
        const validViews: AppView[] = ['chat', 'dashboard', 'settings', 'agents', 'accounts', 'integrations'];
        const activeView: AppView = validViews.includes(state.activeView as AppView)
          ? (state.activeView as AppView)
          : 'chat';
        const validInspectorTabs: InspectorTab[] = ['plan', 'board', 'agents', 'context', 'changes', 'checks', 'memory', 'artifacts', 'activity'];
        const chatWidthPreset = normalizeChatWidthPreset(state.chatWidthPreset);
        const preservedAutomation = version >= 14 && state.automationSettings && typeof state.automationSettings === 'object'
          ? {
              fileWrite: typeof state.automationSettings.fileWrite === 'boolean' ? state.automationSettings.fileWrite : null,
              gitCommit: typeof state.automationSettings.gitCommit === 'boolean' ? state.automationSettings.gitCommit : null,
              packageInstall: typeof state.automationSettings.packageInstall === 'boolean' ? state.automationSettings.packageInstall : null,
            }
          : { fileWrite: null, gitCommit: null, packageInstall: null };
        return {
          ...state,
          activeView,
          selectedModel: state.selectedModel?.includes(':') ? state.selectedModel : '',
          reasoningLevel: (state.reasoningLevel || 'medium').toLowerCase(),
          teamTemplate: normalizeStoredTeamTemplateId(state.teamTemplate),
          agentProfileIds: normalizeAgentProfileSelections(state.agentProfileIds),
          closeBehavior: state.closeBehavior === 'tray' ? 'tray' : 'quit',
          updateBehavior: state.updateBehavior === 'automatic' ? 'automatic' : 'notify',
          timelineDetailMode: ['activity', 'telemetry'].includes(state.timelineDetailMode || '')
            ? state.timelineDetailMode
            : 'summary',
          inspectorTab: validInspectorTabs.includes(state.inspectorTab as InspectorTab) ? state.inspectorTab : 'plan',
          inspectorExpanded: false,
          inspectorCollapsed: true,
          sidebarCollapsed: state.sidebarCollapsed ?? true,
          colorPalette: normalizeColorPalette(state.colorPalette),
          chatWidthPreset,
          chatWidthPx: widthPxForPreset(chatWidthPreset, state.chatWidthPx ?? DEFAULT_CHAT_DISPLAY_PREFERENCES.chatWidthPx),
          alignComposerWithChat: typeof state.alignComposerWithChat === 'boolean'
            ? state.alignComposerWithChat
            : DEFAULT_CHAT_DISPLAY_PREFERENCES.alignComposerWithChat,
          chatFontSize: clampChatFontSize(state.chatFontSize),
          chatLineHeight: normalizeChatLineHeight(state.chatLineHeight),
          chatFontFamily: normalizeChatFontFamily(state.chatFontFamily),
          chatTextTone: normalizeChatTextTone(state.chatTextTone),
          chatCustomTextColorDark: normalizeHexColor(state.chatCustomTextColorDark),
          chatCustomTextColorLight: normalizeHexColor(state.chatCustomTextColorLight),
          automationSettings: preservedAutomation,
          // Direct role selection is now an advanced capability; normal missions always
          // enter through the orchestrator and @mentions can still target specialists.
          selectedRole: 'Orchestrator',
        } as SettingsState;
      },
    },
  ),
);
