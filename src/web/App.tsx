import { useState, useCallback, useRef, useEffect } from 'react';
import { ChatView, type ChatViewHandle } from './components/ChatView';
import { MessageInput } from './components/MessageInput';
import { StatusBar } from './components/StatusBar';
import { AgentSidebar } from './components/AgentSidebar';
import ActivityLog from './components/ActivityLog';
import { AgentProfile } from './components/AgentProfile';
import { ModelPicker } from './components/ModelPicker';
import { CommandPalette } from './components/CommandPalette';
import { SearchBar } from './components/SearchBar';
import { LoginScreen, ForcePasswordChange } from './components/LoginScreen';
import { LocalModelCard } from './components/LocalModelCard';
import { Settings } from './components/Settings';
import { TaskBoard } from './components/TaskBoard';
import { WorkflowsView } from './components/WorkflowsView';
import { useChat } from './hooks/useChat';
import { useTalkMode } from './hooks/useTalkMode';
import { useGrokVoiceS2S } from './hooks/useGrokVoiceS2S';
import { LiveHud } from './components/LiveHud';
import { useTheme } from './hooks/useTheme';
import { useNotifications } from './hooks/useNotifications';
import { useSwipeGesture } from './hooks/useSwipeGesture';
import { useTabGuard } from './hooks/useTabGuard';
import { exportAsMarkdown, exportAsJSON, downloadFile } from './lib/export';
import { getAgentModel, getAgentMethod, getAgentEffort, getAgentThinking } from './lib/types';
import type { Agent, ImageAttachment } from './lib/types';
import { getBackendUrl, isLoopbackBackendUrl, isTauriShell } from './lib/backend';

const VERSION = '0.1.0-beta';

/** True when viewport >= 768px (sm breakpoint) */
function isDesktop(): boolean {
  return typeof window !== 'undefined' && window.innerWidth >= 768;
}

export default function App() {
  const { theme, toggleTheme } = useTheme();
  const tabGuard = useTabGuard();
  const chatViewRef = useRef<ChatViewHandle>(null);
  const { requestPermission, notify } = useNotifications();
  const prevStreamingRef = useRef(false);

  // Dashboard auth state
  const [authState, setAuthState] = useState<'loading' | 'login' | 'authenticated'>('loading');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginLoading, setLoginLoading] = useState(false);
  const [requirePasswordChange, setRequirePasswordChange] = useState(false);

  // Agent selection — restore last selected agent from localStorage
  const [agents, setAgents] = useState<Agent[]>(() => {
    // The desktop window must not paint a stale roster (Codex from the
    // 127.0.0.1 listener) before the live core answers.
    if (isTauriShell()) return [];
    try {
      const cached = localStorage.getItem('shizuha_agents_cache');
      return cached ? JSON.parse(cached) : [];
    } catch { return []; }
  });
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(() => {
    if (isTauriShell()) return null;
    try {
      const savedId = localStorage.getItem('shizuha_selected_agent');
      if (!savedId) return null;
      const cached = localStorage.getItem('shizuha_agents_cache');
      if (!cached) return null;
      const list = JSON.parse(cached) as Agent[];
      const agent = list.find((a) => a.id === savedId) ?? null;
      // Set markdown context for workspace image paths
      if (agent) {
        import('./lib/markdown.js').then((m) => m.setMarkdownAgentContext(agent.username));
      }
      return agent;
    } catch { return null; }
  });
  const [profileOpen, setProfileOpen] = useState(false);
  const restoredRef = useRef(false);
  const agentsInitialFetchedRef = useRef(false);

  // Sidebar visible by default on desktop
  const [sidebarOpen, setSidebarOpen] = useState(isDesktop);
  const [restarting, setRestarting] = useState(false);
  const [shellError, setShellError] = useState<string | null>(null);
  const [resetArmed, setResetArmed] = useState(false);
  const [resettingSession, setResettingSession] = useState(false);
  const [activeView, setActiveView] = useState<'chat' | 'activity'>('chat');

  const applyAgentList = useCallback((rawAgents: Agent[], restoreSelection = false) => {
    const agentList = rawAgents;
    setAgents(agentList);
    try { localStorage.setItem('shizuha_agents_cache', JSON.stringify(agentList)); } catch { /* quota */ }
    setSelectedAgent((prev) => {
      if (prev) {
        const updated = agentList.find((a) => a.id === prev.id);
        if (updated) return updated;
      }
      if (agentList.length === 1) return agentList[0] ?? prev;
      if (!restoreSelection) return prev && agentList.some((a) => a.id === prev.id) ? prev : null;
      const savedId = localStorage.getItem('shizuha_selected_agent');
      if (!savedId) return null;
      return agentList.find((a) => a.id === savedId) ?? null;
    });
    if (restoreSelection) {
      restoredRef.current = true;
    }
  }, []);

  // Handlers for WS-pushed agent state
  const handleAgentsSnapshot = useCallback((rawAgents: unknown[]) => {
    applyAgentList(rawAgents as Agent[]);
  }, [applyAgentList]);

  const handleAgentUpdated = useCallback((rawAgent: unknown) => {
    const updated = rawAgent as Agent;
    setAgents((prev) => {
      const idx = prev.findIndex((a) => a.id === updated.id);
      let next: Agent[];
      if (idx < 0) {
        // New agent — add if enabled
        next = updated.enabled !== false ? [...prev, updated] : prev;
      } else if (updated.enabled === false) {
        // Agent disabled — remove from list
        next = prev.filter((a) => a.id !== updated.id);
      } else {
        // Agent updated — replace in place
        next = [...prev];
        next[idx] = updated;
      }
      // Update cache
      try { localStorage.setItem('shizuha_agents_cache', JSON.stringify(next)); } catch { /* quota */ }
      return next;
    });
    // Update selectedAgent if it's the one that changed
    setSelectedAgent((prev) => {
      if (!prev || prev.id !== updated.id) return prev;
      if (updated.enabled === false) return null; // Deselect disabled agent
      return updated;
    });
  }, []);

  const handleSyncEvent = useCallback((event: { type: string; [key: string]: unknown }) => {
    if (event.type === 'sync_pending_update') {
      setSyncPending(prev => [...prev, event.update as any]);
    } else if (event.type === 'sync_conflicts') {
      setSyncConflicts(event.conflicts as any[]);
    }
  }, []);

  // ── Auth helpers ──

  /** Try to login with given credentials. Returns true on success. */
  const tryLogin = useCallback(async (username: string, password: string): Promise<boolean> => {
    try {
      const res = await fetch('/v1/dashboard/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (res.ok) {
        localStorage.setItem('shizuha_auth', JSON.stringify({ username, password }));
        // SEC-642: Check if password change is required (default credentials)
        const data = await res.clone().json().catch(() => ({}));
        if (data.requirePasswordChange) {
          setRequirePasswordChange(true);
        }
        return true;
      }
    } catch { /* network error */ }
    return false;
  }, []);

  /** Try to re-authenticate using stored credentials. Returns true on success. */
  const tryAutoReauth = useCallback(async (): Promise<boolean> => {
    try {
      const raw = localStorage.getItem('shizuha_auth');
      if (!raw) return false;
      const { username, password } = JSON.parse(raw);
      if (!username || !password) return false;
      return await tryLogin(username, password);
    } catch {
      return false;
    }
  }, [tryLogin]);

  const handleDashboardAuthExpired = useCallback(async (): Promise<boolean> => {
    if (isLoopbackBackendUrl(getBackendUrl())) {
      setAuthState('authenticated');
      setLoginError(null);
      return true;
    }
    const ok = await tryAutoReauth();
    if (ok) {
      setAuthState('authenticated');
      setLoginError(null);
      return true;
    }
    setAuthState('login');
    setLoginError('Session expired — please sign in again');
    return false;
  }, [tryAutoReauth]);

  const chat = useChat({
    agentId: selectedAgent?.id ?? null,
    authState,
    onAgentsSnapshot: handleAgentsSnapshot,
    onAgentUpdated: handleAgentUpdated,
    onDashboardAuthExpired: handleDashboardAuthExpired,
    onSyncEvent: handleSyncEvent,
  });

  const fetchAgentsHttp = useCallback(async () => {
    const res = await fetch('/v1/agents');
    if (!res.ok) {
      throw new Error(`agents fetch failed: ${res.status}`);
    }
    const data = await res.json() as { agents?: Agent[] };
    applyAgentList(data.agents ?? [], true);
  }, [applyAgentList]);

  // Check session on mount — auto-reauth if session expired.
  // A loopback core already trusts this machine, so Desktop (and a local
  // browser) opens straight into chat. A remote core still asks for the
  // dashboard password.
  useEffect(() => {
    if (isLoopbackBackendUrl(getBackendUrl())) {
      setAuthState('authenticated');
      return;
    }
    (async () => {
      try {
        const r = await fetch('/v1/dashboard/session');
        const data = await r.json();
        if (data.authenticated) {
          // SEC-642: If default password is in use, force password change
          if (data.requirePasswordChange) {
            setRequirePasswordChange(true);
            setAuthState('authenticated');
            return;
          }
          // Daemon epoch check — detect daemon restart and clear stale chat caches.
          // Without this, localStorage has messages from previous daemon lifetimes
          // that flash before cursor_reset clears them (the "flip-flop" bug).
          if (data.daemonEpoch) {
            const storedEpoch = localStorage.getItem('shizuha_daemon_epoch');
            if (storedEpoch && storedEpoch !== data.daemonEpoch) {
              // Daemon restarted — clear all chat caches and cursors
              const keysToRemove: string[] = [];
              for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key?.startsWith('shizuha_chat_') || key?.startsWith('shizuha_cursor_')) {
                  keysToRemove.push(key);
                }
              }
              keysToRemove.forEach(k => localStorage.removeItem(k));
              if (keysToRemove.length > 0) {
                console.log(`[Dashboard] Daemon epoch changed — cleared ${keysToRemove.length} stale cache entries`);
              }
            }
            localStorage.setItem('shizuha_daemon_epoch', data.daemonEpoch);
          }
          setAuthState('authenticated');
          return;
        }
      } catch { /* daemon down */ }

      // Session invalid — try auto-reauth from stored credentials
      if (await tryAutoReauth()) {
        setAuthState('authenticated');
      } else {
        setAuthState('login');
      }
    })();
  }, [tryAutoReauth]);

  useEffect(() => {
    if (authState !== 'authenticated') return;
    fetchAgentsHttp().catch(() => { /* WS RPC path can still recover later */ });
  }, [authState, fetchAgentsHttp]);

  // Global 401 interceptor — auto-reauth, only show login if that fails too
  const reauthing = useRef(false);
  useEffect(() => {
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const res = await originalFetch(...args);
      // SEC-642: Intercept 403 with requirePasswordChange flag
      if (res.status === 403) {
        try {
          const cloned = res.clone();
          const body = await cloned.json();
          if (body.requirePasswordChange) {
            setRequirePasswordChange(true);
            return res;
          }
        } catch { /* not JSON or no requirePasswordChange — fall through */ }
      }
      if (res.status === 401) {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request).url;
        if (!isLoopbackBackendUrl(getBackendUrl()) && !url.includes('/v1/dashboard/login') && !url.includes('/v1/dashboard/session')) {
          // Try silent re-auth (only one at a time to avoid stampede)
          if (!reauthing.current) {
            reauthing.current = true;
            const ok = await tryAutoReauth();
            reauthing.current = false;
            if (ok) {
              // Retry the original request with the new session cookie
              return originalFetch(...args);
            }
          }
          setAuthState('login');
          setLoginError('Session expired — please sign in again');
        }
      }
      return res;
    };
    return () => { window.fetch = originalFetch; };
  }, [tryAutoReauth]);

  const handleLogin = useCallback(async (username: string, password: string) => {
    setLoginLoading(true);
    setLoginError(null);
    try {
      const ok = await tryLogin(username, password);
      if (ok) {
        setAuthState('authenticated');
        // WS will connect automatically — useChat effect fires on authState change
      } else {
        setLoginError('Invalid username or password');
      }
    } catch {
      setLoginError('Network error');
    } finally {
      setLoginLoading(false);
    }
  }, [tryLogin]);

  const handleLogout = useCallback(async () => {
    await fetch('/v1/dashboard/logout', { method: 'POST' }).catch(() => {});
    localStorage.removeItem('shizuha_auth');
    // Wipe the IndexedDB chat cache + persistent send outbox so the next
    // user on the same browser starts clean. Both are per-browser, not
    // per-account, so cross-account leakage would be real.
    try {
      localStorage.removeItem('shizuha_connect_outbox_v1');
      localStorage.removeItem('shizuha_connect_cursor_v1');
      const { clearAllCachedMessages } = await import('./lib/connect-cache');
      await clearAllCachedMessages();
    } catch { /* non-fatal */ }
    setAuthState('login');
    setLoginError(null);
  }, []);

  // UI state
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [taskBoardOpen, setTaskBoardOpen] = useState(false);
  const [workflowsOpen, setWorkflowsOpen] = useState(false);
  const [syncPending, setSyncPending] = useState<Array<{ agent_id: string; field: string; new_value: unknown; old_value: unknown; updated_by: string }>>([]);
  const [syncConflicts, setSyncConflicts] = useState<Array<{ username: string; reason: string }>>([]);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);

  // Notify on stream completion when tab is not focused
  useEffect(() => {
    if (prevStreamingRef.current && !chat.isStreaming) {
      const lastMsg = chat.messages[chat.messages.length - 1];
      const preview = lastMsg?.content?.slice(0, 80) || 'Response complete';
      const agentName = selectedAgent?.name ?? 'Shizuha';
      notify(agentName, { body: preview, tag: `shizuha-${selectedAgent?.id}` });
    }
    prevStreamingRef.current = chat.isStreaming;
  }, [chat.isStreaming, chat.messages, selectedAgent, notify]);

  // Show sidebar on resize to desktop
  useEffect(() => {
    const handler = () => {
      if (isDesktop()) setSidebarOpen(true);
    };
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === 'k') { e.preventDefault(); setCommandPaletteOpen((v) => !v); }
      if (mod && e.key === 'b') { e.preventDefault(); setSidebarOpen((v) => !v); }
      if (mod && e.key === 'f') { e.preventDefault(); setSearchOpen((v) => !v); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Mobile swipe: edge-right opens sidebar, left-swipe closes it
  useSwipeGesture({
    onSwipeRight: () => { if (!sidebarOpen) setSidebarOpen(true); },
    onSwipeLeft: () => { if (sidebarOpen && !isDesktop()) setSidebarOpen(false); },
  });

  // Fetch agents via RPC when WS connects, and restore selection
  useEffect(() => {
    if (!chat.wsConnected || agentsInitialFetchedRef.current) return;
    agentsInitialFetchedRef.current = true;
    chat.rpc('agents.list').then((result) => {
      const data = result as { agents: Agent[] };
      applyAgentList(data.agents ?? [], true);
    }).catch(() => { /* ignore — WS not ready yet */ });
  }, [applyAgentList, chat.wsConnected, chat.rpc]);

  // Reset initial fetch flag when WS disconnects (so we re-fetch on reconnect)
  useEffect(() => {
    if (!chat.wsConnected) {
      agentsInitialFetchedRef.current = false;
    }
  }, [chat.wsConnected]);

  const handleSelectAgent = useCallback((agent: Agent) => {
    setSelectedAgent(agent);
    setProfileOpen(false);
    localStorage.setItem('shizuha_selected_agent', agent.id);
    // Set markdown context for workspace image path rewriting
    import('./lib/markdown.js').then((m) => m.setMarkdownAgentContext(agent.username));
    // useChat handles save/restore via localStorage when agentId changes
    if (!isDesktop()) setSidebarOpen(false);
  }, []);

  const handleAgentConfigUpdated = useCallback(async () => {
    // After config update, refetch the agent list via RPC
    try {
      const result = await chat.rpc('agents.list') as { agents: Agent[] };
      applyAgentList(result.agents ?? []);
    } catch { /* server will push updates anyway */ }
  }, [applyAgentList, chat.rpc]);

  const handleModelSelect = useCallback((model: string) => {
    chat.setModel(model);
    setModelPickerOpen(false);
  }, [chat]);

  // Quick-update agent model chain settings from status bar
  const patchAgentChain = useCallback(async (updates: Partial<{ method: string; model: string; reasoningEffort: string; thinkingLevel: string }>) => {
    if (!selectedAgent) return;
    const currentModel = getAgentModel(selectedAgent);
    const chain = selectedAgent.modelFallbacks?.length
      ? [...selectedAgent.modelFallbacks]
      : [{ method: selectedAgent.executionMethod ?? 'shizuha', model: currentModel }];
    if (chain.length === 0) return;
    const entry = { ...chain[0]! };
    if (updates.method !== undefined) entry.method = updates.method;
    if (updates.model !== undefined) entry.model = updates.model;
    if (updates.reasoningEffort !== undefined) {
      if (updates.reasoningEffort) entry.reasoningEffort = updates.reasoningEffort;
      else delete entry.reasoningEffort;
    }
    if (updates.thinkingLevel !== undefined) {
      if (updates.thinkingLevel) entry.thinkingLevel = updates.thinkingLevel;
      else delete entry.thinkingLevel;
    }
    chain[0] = entry;
    try {
      await chat.rpc('agents.update', { agent_id: selectedAgent.id, modelFallbacks: chain });
      // Server will broadcast agent_updated — no need to manually refetch
    } catch { /* ignore */ }
  }, [selectedAgent, chat.rpc]);

  const handleScrollToMessage = useCallback((messageId: string) => {
    setHighlightMsgId(messageId);
    chatViewRef.current?.scrollToMessage(messageId);
    setTimeout(() => setHighlightMsgId(null), 2500);
  }, []);

  const handleSendMessage = useCallback((text: string, images?: ImageAttachment[]) => {
    chat.sendMessage(text, images);
  }, [chat]);

  // Talk Mode (voice input/output)
  const talk = useTalkMode({
    onTranscription: (text) => {
      // Auto-send transcribed text as a message
      chat.sendMessage(text);
    },
  });
  const live = useGrokVoiceS2S({
    agentUsername: selectedAgent?.username,
    messages: chat.messages,
    onHeard: (text) => chat.appendLocalMessage('user', text),
    onReply: (text) => chat.appendLocalMessage('assistant', text),
  });

  // Auto-speak agent responses when talk mode is active
  const lastMessageRef = useRef<string>('');
  useEffect(() => {
    if (!talk.enabled || talk.phase === 'recording') return;
    const msgs = chat.messages;
    if (msgs.length === 0) return;
    const last = msgs[msgs.length - 1];
    if (last?.role !== 'assistant' || !last.content) return;
    const content = typeof last.content === 'string' ? last.content : '';
    if (content && content !== lastMessageRef.current && !chat.isStreaming) {
      lastMessageRef.current = content;
      talk.speak(content);
    }
  }, [chat.messages, chat.isStreaming, talk.enabled, talk.phase]);


  const handleCommandAction = useCallback((actionId: string) => {
    setCommandPaletteOpen(false);
    switch (actionId) {
      case 'clearMessages': chat.clearMessages(); break;
      case 'clearAllMessages': chat.clearAllMessages(); break;
      case 'exportMarkdown': {
        const md = exportAsMarkdown(chat.messages);
        downloadFile(md, `shizuha-${selectedAgent?.username ?? 'chat'}-${Date.now()}.md`, 'text/markdown');
        break;
      }
      case 'exportJSON': {
        const json = exportAsJSON(chat.messages);
        downloadFile(json, `shizuha-${selectedAgent?.username ?? 'chat'}-${Date.now()}.json`, 'application/json');
        break;
      }
      case 'openModelPicker': setModelPickerOpen(true); break;
      case 'toggleSidebar': setSidebarOpen((v) => !v); break;
      case 'toggleTheme': toggleTheme(); break;
      case 'openSearch': setSearchOpen(true); break;
      case 'enableNotifications': requestPermission(); break;
      case 'openSettings': setSettingsOpen(true); break;
      case 'logout': handleLogout(); break;
    }
  }, [chat, selectedAgent, toggleTheme, requestPermission, handleLogout]);

  // Tab guard — only one dashboard tab allowed at a time
  if (tabGuard.isActive === false) {
    return (
      <div className="sd-field h-[100dvh] flex items-center justify-center">
        <div className="flex flex-col items-center gap-6 text-center px-6 max-w-md">
          <div className="w-16 h-16 rounded-2xl bg-shizuha-600/20 flex items-center justify-center">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-8 h-8 text-shizuha-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 17.25v1.007a3 3 0 0 1-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0 1 15 18.257V17.25m6-12V15a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 15V5.25A2.25 2.25 0 0 1 5.25 3h13.5A2.25 2.25 0 0 1 21 5.25Z" />
            </svg>
          </div>
          <div>
            <h2 className="text-lg font-semibold text-zinc-200">Shizuha is open in another tab</h2>
            <p className="text-sm text-zinc-500 mt-2">
              Only one dashboard tab can be active at a time to keep your chat in sync.
            </p>
          </div>
          <button
            onClick={tabGuard.claim}
            className="px-6 py-2.5 bg-shizuha-600 hover:bg-shizuha-500 text-white text-sm font-medium rounded-lg transition-colors cursor-pointer"
          >
            Use here
          </button>
        </div>
      </div>
    );
  }

  // Loading
  if (authState === 'loading' || tabGuard.isActive === null) {
    return (
      <div className="sd-field h-[100dvh] flex items-center justify-center">
        <div className="flex items-center gap-3 text-zinc-500">
          <div className="w-5 h-5 border-2 border-zinc-700 border-t-zinc-400 rounded-full animate-spin" />
          <span className="text-sm">Connecting...</span>
        </div>
      </div>
    );
  }

  // Login
  if (authState === 'login') {
    return (
      <LoginScreen
        onLogin={handleLogin}
        error={loginError}
        isLoading={loginLoading}
      />
    );
  }

  // SEC-642: Force password change before allowing dashboard access
  if (requirePasswordChange) {
    return (
      <ForcePasswordChange
        onPasswordChanged={() => {
          setRequirePasswordChange(false);
          // Session was invalidated by password change — reload to re-login with new password
          // (ForcePasswordChange already updated the stored credentials in localStorage)
          window.location.reload();
        }}
        onLogout={handleLogout}
      />
    );
  }

  const agentModel = selectedAgent ? getAgentModel(selectedAgent) : null;
  const agentMethod = selectedAgent ? getAgentMethod(selectedAgent) : null;
  const agentEffort = selectedAgent ? getAgentEffort(selectedAgent) : undefined;
  const agentThinking = selectedAgent ? getAgentThinking(selectedAgent) : undefined;

  return (
    <div className="sd-field h-[100dvh] flex overflow-hidden">
      {/* Mobile sidebar backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Agent sidebar. In-flow from tablet width up. Below that it is an overlay with a scrim. */}
      <div className={
        sidebarOpen
          ? 'fixed inset-y-0 left-0 z-40 md:relative md:z-auto'
          : 'hidden'
      }>
        <AgentSidebar
          isOpen={sidebarOpen}
          selectedAgentId={selectedAgent?.id ?? null}
          agents={agents}
          onSelectAgent={handleSelectAgent}
          onAgentCreated={(agent) => {
            setAgents((prev) => prev.some((a) => a.id === agent.id) ? prev : [...prev, agent]);
            handleSelectAgent(agent);
            void fetchAgentsHttp().catch(() => {});
          }}
          onAgentDeleted={(agentId) => {
            setAgents((prev) => prev.filter((agent) => agent.id !== agentId));
            setSelectedAgent((prev) => (prev?.id === agentId ? null : prev));
          }}
          onClose={() => setSidebarOpen(false)}
        />
      </div>

      {/* Sync notifications */}
      {syncConflicts.length > 0 && (
        <div className="fixed top-0 left-0 right-0 z-50 bg-red-900/95 border-b border-red-700 px-4 py-2 text-sm text-red-100">
          <strong>Platform Link Blocked</strong> — {syncConflicts.length} agent conflict(s):
          {syncConflicts.map((c, i) => (
            <span key={i} className="ml-2 font-mono text-red-300">@{c.username}</span>
          ))}
          <span className="ml-2 text-red-400">Resolve via Settings → Agents</span>
          <button onClick={() => setSyncConflicts([])} className="ml-4 text-red-400 hover:text-red-200 cursor-pointer">×</button>
        </div>
      )}
      {syncPending.length > 0 && (
        <div className="fixed top-0 left-0 right-0 z-50 bg-blue-900/95 border-b border-blue-700 px-4 py-2 text-sm text-blue-100 flex items-center">
          <span>
            <strong>Platform Update</strong> — {syncPending.length} pending change(s) from platform
          </span>
          <div className="ml-auto flex gap-2">
            <button onClick={async () => {
              for (const u of syncPending) {
                await fetch('/v1/sync/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ agent_id: u.agent_id, field: u.field, action: 'accept' }) });
              }
              setSyncPending([]);
            }} className="px-2 py-0.5 bg-blue-700 hover:bg-blue-600 rounded text-xs cursor-pointer">Accept All</button>
            <button onClick={async () => {
              for (const u of syncPending) {
                await fetch('/v1/sync/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ agent_id: u.agent_id, field: u.field, action: 'reject' }) });
              }
              setSyncPending([]);
            }} className="px-2 py-0.5 bg-zinc-700 hover:bg-zinc-600 rounded text-xs cursor-pointer">Reject All</button>
            <button onClick={() => setSyncPending([])} className="text-blue-400 hover:text-blue-200 cursor-pointer">×</button>
          </div>
        </div>
      )}

      {/* Main content */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Header */}
        <header className="flex min-w-0 items-center justify-between gap-2 px-2 sm:px-4 py-2 sm:py-2.5 border-b sd-bar safe-top">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5">
            {/* Sidebar toggle — only when sidebar is closed */}
            {!sidebarOpen && (
              <button
                onClick={() => setSidebarOpen(true)}
                className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
                title="Toggle sidebar (Ctrl+B)"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
            )}

            {/* Agent header — clickable to show profile */}
            {selectedAgent ? (
              <button
                onClick={() => setProfileOpen(true)}
                className="flex min-w-0 max-w-full items-center gap-2 hover:bg-white/[0.06] rounded-lg px-1.5 py-1 transition-colors cursor-pointer"
                title="View agent settings"
              >
                <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-full bg-shizuha-600 flex items-center justify-center relative">
                  <span className="text-xs sm:text-sm font-bold text-white">
                    {selectedAgent.name.slice(0, 2).toUpperCase()}
                  </span>
                  <span className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-[#0b0b12] ${
                    selectedAgent.status === 'running' ? 'bg-green-400'
                      : selectedAgent.status === 'error' ? 'bg-red-400'
                      : selectedAgent.status === 'starting' ? 'bg-yellow-400 animate-pulse'
                      : 'bg-zinc-500'
                  }`} />
                </div>
                <div className="min-w-0 text-left">
                  <div className="flex items-center gap-1.5">
                    <h1 className="min-w-[4.5rem] shrink-0 truncate text-sm font-semibold text-zinc-100">{selectedAgent.name}</h1>
                    <svg className="w-3 h-3 text-zinc-500" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                      <path d="M4 5l2 2 2-2" />
                    </svg>
                  </div>
                  <p className="flex min-w-0 items-center gap-1 text-[10px] text-zinc-500">
                    <span className="truncate">{selectedAgent.role ?? 'Agent'} · {agentMethod}</span>
                    {selectedAgent.runtimeEnvironment === 'bare_metal' && (
                      <span className="bg-white/10 text-zinc-300 px-1 rounded text-[9px]" title="Runs on this Mac">host</span>
                    )}
                    {agentEffort && <span className="bg-amber-500/15 text-amber-400 px-1 rounded text-[9px]">{agentEffort}</span>}
                    {agentThinking && <span className="bg-blue-500/15 text-blue-400 px-1 rounded text-[9px]">thinking:{agentThinking}</span>}
                  </p>
                </div>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-shizuha-600 flex items-center justify-center">
                  <span className="text-xs sm:text-sm font-bold text-white">S</span>
                </div>
                <div>
                  <h1 className="text-sm font-semibold text-zinc-100">Shizuha</h1>
                  <p className="text-[10px] text-zinc-600">v{VERSION}</p>
                </div>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {/* Chat / Activity tab toggle */}
            {selectedAgent && (
              <div className="flex bg-white/[0.06] rounded-lg p-0.5 mr-1">
                <button
                  onClick={() => setActiveView('chat')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${activeView === 'chat' ? 'bg-zinc-700 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300'}`}
                >
                  Chat
                </button>
                <button
                  onClick={() => setActiveView('activity')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors ${activeView === 'activity' ? 'bg-zinc-700 text-zinc-200' : 'text-zinc-500 hover:text-zinc-300'}`}
                >
                  Activity
                </button>
              </div>
            )}
            {/* Restart agent */}
            {selectedAgent && (
              <button
                onClick={async () => {
                  setRestarting(true);
                  setShellError(null);
                  try {
                    await chat.rpc('agents.restart', { agent_id: selectedAgent.id });
                    chat.restartSession();
                  } catch (e) {
                    setShellError(e instanceof Error ? e.message : 'Restart failed');
                  } finally {
                    setTimeout(() => setRestarting(false), 5000);
                  }
                }}
                disabled={restarting}
                className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-amber-400 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                title="Restart agent"
              >
                <svg className={`w-4 h-4 ${restarting ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
              </button>
            )}

            {/* Reset runtime session */}
            {selectedAgent && (
              <button
                onClick={async () => {
                  if (!resetArmed) {
                    setResetArmed(true);
                    setShellError(`Reset ${selectedAgent.name}'s runtime session? This clears the durable conversation. Click reset again to confirm.`);
                    return;
                  }
                  setResetArmed(false);
                  setShellError(null);
                  setResettingSession(true);
                  try {
                    const res = await fetch(`/v1/agents/${selectedAgent.id}/reset-session`, { method: 'POST' });
                    if (!res.ok) {
                      const body = await res.json().catch(() => ({}));
                      throw new Error(body.error || `Reset failed (${res.status})`);
                    }
                    chat.clearMessages();
                    chat.restartSession();
                  } catch (e) {
                    setShellError(e instanceof Error ? e.message : 'Reset failed');
                  } finally {
                    setTimeout(() => setResettingSession(false), 5000);
                  }
                }}
                disabled={resettingSession}
                className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                title="Reset runtime session"
              >
                <svg className={`w-4 h-4 ${resettingSession ? 'animate-pulse' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 6.75h18M8.25 6.75V4.875A1.875 1.875 0 0110.125 3h3.75A1.875 1.875 0 0115.75 4.875V6.75m-9 0v12.375A1.875 1.875 0 008.625 21h6.75a1.875 1.875 0 001.875-1.875V6.75M10 11.25v5.25m4-5.25v5.25" />
                </svg>
              </button>
            )}

            {/* Clear chat */}
            {selectedAgent && chat.messages.length > 0 && (
              <button
                onClick={() => chat.clearMessages()}
                className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-red-400 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
                title="Clear chat"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                </svg>
              </button>
            )}

            {/* Clear all chats */}
            {selectedAgent && (
              <button
                onClick={() => chat.clearAllMessages()}
                className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-red-400 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
                title="Clear all chats"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5m6 4.125l2.25 2.25m0 0l2.25 2.25M12 13.875l2.25-2.25M12 13.875l-2.25 2.25M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
                </svg>
              </button>
            )}

            {/* Search */}
            {selectedAgent && (
              <button
                onClick={() => setSearchOpen((v) => !v)}
                className="flex w-8 h-8 items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
                title="Search (Ctrl+F)"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" strokeLinecap="round" />
                </svg>
              </button>
            )}

            {/* Command palette */}
            <button
              onClick={() => setCommandPaletteOpen(true)}
              className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
              title="Command palette (Ctrl+K)"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" d="M12 6.042A8.967 8.967 0 0 0 6 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 0 1 6 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 0 1 6-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0 0 18 18a8.967 8.967 0 0 0-6 2.292m0-14.25v14.25" />
              </svg>
            </button>

            {/* Tasks */}
            <button
              onClick={() => setTaskBoardOpen(true)}
              className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
              title="Tasks"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 0 0 2.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 0 0-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75 2.25 2.25 0 0 0-.1-.664m-5.8 0A2.251 2.251 0 0 1 13.5 2.25H15a2.25 2.25 0 0 1 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25ZM6.75 12h.008v.008H6.75V12Zm0 3h.008v.008H6.75V15Zm0 3h.008v.008H6.75V18Z" />
              </svg>
            </button>

            {/* Workflows */}
            <button
              onClick={() => setWorkflowsOpen(true)}
              className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
              title="Workflows"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" />
              </svg>
            </button>

            {/* Settings */}
            <button
              onClick={() => setSettingsOpen(true)}
              className="w-8 h-8 flex items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
              title="Settings"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 0 1 0 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 0 1 0-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28Z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
              </svg>
            </button>

            {/* Theme toggle */}
            <button
              onClick={toggleTheme}
              className="hidden sm:flex w-8 h-8 items-center justify-center text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.06] rounded-lg transition-colors cursor-pointer"
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            >
              {theme === 'dark' ? '☀' : '🌙'}
            </button>
          </div>
        </header>
        {shellError && (
          <div className="px-3 py-2 text-xs text-red-200 bg-red-950/80 border-b border-red-900/50 flex items-start gap-2" role="alert">
            <span className="flex-1">{shellError}</span>
            <button type="button" onClick={() => setShellError(null)} className="text-red-300 hover:text-white cursor-pointer">Dismiss</button>
          </div>
        )}

        {/* Chat area */}
        <div className="flex-1 flex flex-col relative min-h-0">
          <SearchBar
            isOpen={searchOpen}
            messages={chat.messages}
            onClose={() => setSearchOpen(false)}
            onScrollToMessage={handleScrollToMessage}
          />

          {selectedAgent ? (
            activeView === 'chat' ? (
              <>
              <LiveHud
                callState={live.callState}
                callError={live.callError}
                muted={live.muted}
                lastHeard={live.lastHeard}
                lastReply={live.lastReply}
                agentLabel={selectedAgent.name}
                onMute={live.toggleMute}
                onEnd={live.endCall}
                onRetry={live.retryCall}
              />
              <ChatView
                ref={chatViewRef}
                messages={chat.messages}
                isStreaming={chat.isStreaming}
                streamingContent={chat.streamingContent}
                activeTools={chat.activeTools}
                reasoningSummaries={chat.reasoningSummaries}
                highlightMessageId={highlightMsgId}
                agentId={selectedAgent.id}
                onLocalModel={(modelId) => chat.setModel(modelId)}
              />
              </>
            ) : (
              <ActivityLog agentId={selectedAgent.id} agentName={selectedAgent.name} />
            )
          ) : (
            <NoAgentSelected onOpenSidebar={() => setSidebarOpen(true)} sidebarOpen={sidebarOpen} />
          )}
        </div>

        {/* Input */}
        {selectedAgent && (
          <div className="safe-bottom">
            <MessageInput
              onSend={handleSendMessage}
              onCancel={chat.cancelStream}
              isStreaming={chat.isStreaming}
              placeholder={`Message ${selectedAgent.name}...`}
              talkPhase={talk.phase}
              talkEnabled={talk.enabled}
              onToggleTalk={talk.toggleTalkMode}
              onStartRecording={talk.startRecording}
              onStopRecording={talk.stopRecording}
              onStopSpeaking={talk.stopSpeaking}
              recordingDuration={talk.recordingDuration}
              micSupported={talk.micSupported}
              talkError={talk.error}
              liveAvailable={Boolean(selectedAgent)}
              liveActive={live.callState !== 'idle' && live.callState !== 'error'}
              onToggleLive={() => {
                if (live.isCallActive()) live.endCall();
                else live.startCall();
              }}
            />
          </div>
        )}

        {/* Mobile-only compact status strip */}
        {selectedAgent && (
          <div className="flex items-center justify-between px-3 py-1 border-t sd-bar text-[10px] sm:hidden">
            <div className="flex items-center gap-2 min-w-0">
              {chat.wsConnected !== undefined && (
                <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${chat.wsConnected ? 'bg-green-400' : 'bg-red-400 animate-pulse'}`} />
              )}
              <span className="text-zinc-500 truncate font-mono">{agentMethod}/{agentModel}</span>
              {chat.isStreaming && (
                <span className="flex items-center gap-1 text-shizuha-400 flex-shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-shizuha-400 animate-pulse" />
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 flex-shrink-0 ml-2 text-zinc-600">
              {(chat.totalInputTokens + chat.totalOutputTokens) > 0 && (
                <span>
                  {(chat.totalInputTokens + chat.totalOutputTokens) > 1000
                    ? `${((chat.totalInputTokens + chat.totalOutputTokens) / 1000).toFixed(1)}k`
                    : chat.totalInputTokens + chat.totalOutputTokens} tok
                </span>
              )}
              {chat.turnCount > 0 && <span>{chat.turnCount}t</span>}
            </div>
          </div>
        )}

        {/* Status bar (desktop) */}
        {selectedAgent && (
          <div className="hidden sm:block">
            <StatusBar
              model={agentModel ?? ''}
              method={agentMethod ?? undefined}
              effort={agentEffort}
              thinking={agentThinking}
              mode={chat.mode}
              sessionId={chat.sessionId}
              totalInputTokens={chat.totalInputTokens}
              totalOutputTokens={chat.totalOutputTokens}
              turnCount={chat.turnCount}
              isStreaming={chat.isStreaming}
              error={chat.error}
              wsConnected={chat.wsConnected}
              onModeChange={chat.setMode}
              onMethodChange={(m) => patchAgentChain({ method: m })}
              onModelChange={(m) => patchAgentChain({ model: m })}
              onEffortChange={(e) => patchAgentChain({ reasoningEffort: e })}
              onThinkingChange={(t) => patchAgentChain({ thinkingLevel: t })}
            />
          </div>
        )}
      </div>

      {/* Agent profile panel */}
      {selectedAgent && (
        <AgentProfile
          agent={selectedAgent}
          isOpen={profileOpen}
          onClose={() => setProfileOpen(false)}
          onAgentUpdated={handleAgentConfigUpdated}
        />
      )}

      {/* Overlays */}
      <ModelPicker
        isOpen={modelPickerOpen}
        currentModel={chat.model}
        onSelect={handleModelSelect}
        onClose={() => setModelPickerOpen(false)}
        authHeaders={() => ({})}
      />

      <CommandPalette
        isOpen={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onAction={handleCommandAction}
      />

      <Settings
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onLogout={() => { setSettingsOpen(false); handleLogout(); }}
      />
      <TaskBoard
        isOpen={taskBoardOpen}
        onClose={() => setTaskBoardOpen(false)}
      />
      <WorkflowsView
        isOpen={workflowsOpen}
        onClose={() => setWorkflowsOpen(false)}
      />
    </div>
  );
}

function NoAgentSelected({ onOpenSidebar, sidebarOpen }: { onOpenSidebar: () => void; sidebarOpen: boolean }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="flex flex-col items-center px-4 py-4">
        <div className="sd-glass sd-glass-hover w-full max-w-md px-4 py-4 sm:px-6">
          <h1 data-testid="desktop-hero" className="text-3xl font-light tracking-tight">
            <span className="text-indigo-400/70">静葉</span>{' '}
            <span className="font-medium">Shizuha</span>
          </h1>
          <p className="sd-kicker mt-1">Select an agent, or sign in below.</p>
          <LocalModelCard onSaved={() => {}} />
          {!sidebarOpen && (
            <button
              onClick={onOpenSidebar}
              className="mt-4 px-4 py-2 bg-shizuha-600 hover:bg-shizuha-500 text-white text-sm rounded-lg transition-colors cursor-pointer"
            >
              Show Agents
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
