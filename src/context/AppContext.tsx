import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Project, StorageAdapter, LocalStorageAdapter, GoogleSheetsAdapter } from '../services/storage';
import { useAuth } from './AuthContext';
import { getCurrentLocalMonth, parseHash } from '../utils/navigation';

export type ViewType = 'project-selector' | 'dashboard';

export interface AppContextType {
  projects: Project[];
  activeProject: Project | null;
  currentView: ViewType;
  isLoading: boolean;
  isProjectsLoaded: boolean;
  error: string | null;
  storageAdapter: StorageAdapter;
  loadProjects: () => Promise<void>;
  selectProject: (projectId: string | null) => void;
  createNewProject: (name: string) => Promise<Project>;
  renameProject: (projectId: string, newName: string) => Promise<Project>;
  deleteProjectById: (projectId: string) => Promise<void>;
  setCurrentView: (view: ViewType) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    isAuthenticated,
    isMockMode,
    isLoading: authIsLoading,
    isRecoveringSession,
    isOfflineSession,
    refreshAccessToken,
    setShowSessionExpiredModal,
  } = useAuth();

  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [currentView, setCurrentView] = useState<ViewType>('project-selector');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isProjectsLoaded, setIsProjectsLoaded] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const isAuthenticatedRef = useRef<boolean>(isAuthenticated);
  isAuthenticatedRef.current = isAuthenticated;

  const isMockModeRef = useRef<boolean>(isMockMode);
  isMockModeRef.current = isMockMode;

  const isRecoveringSessionRef = useRef<boolean>(isRecoveringSession);
  isRecoveringSessionRef.current = isRecoveringSession;

  const isOfflineSessionRef = useRef<boolean>(isOfflineSession);
  isOfflineSessionRef.current = isOfflineSession;

  const handleAuthError = useCallback(
    (status: number) => {
      if (status !== 401) return;
      if (
        !isAuthenticatedRef.current ||
        isMockModeRef.current ||
        isRecoveringSessionRef.current ||
        isOfflineSessionRef.current
      ) {
        return;
      }
      setShowSessionExpiredModal(true);
    },
    [setShowSessionExpiredModal]
  );

  const adapterRefreshAccessToken = useCallback(
    () =>
      refreshAccessToken({
        reason: '401_retry',
        force: true,
        throwOnTransient: true,
      }),
    [refreshAccessToken]
  );

  // Memoize storage adapter selection based on AuthContext state.
  // handleAuthError and adapterRefreshAccessToken remain referentially stable across
  // token rotations so GoogleSheetsAdapter and its in-memory cache are never rebuilt.
  const storageAdapter: StorageAdapter = useMemo(() => {
    if (isMockMode) {
      return new LocalStorageAdapter();
    } else {
      return new GoogleSheetsAdapter(
        () => localStorage.getItem('expense_google_token'),
        handleAuthError,
        adapterRefreshAccessToken
      );
    }
  }, [isMockMode, handleAuthError, adapterRefreshAccessToken]);

  useEffect(() => {
    interface WindowWithPlaywright extends Window {
      __PLAYWRIGHT__?: boolean;
      expenseStorage?: StorageAdapter;
    }
    const win = typeof window !== 'undefined' ? (window as unknown as WindowWithPlaywright) : undefined;
    if (win && (import.meta.env.DEV || win.__PLAYWRIGHT__)) {
      win.expenseStorage = storageAdapter;
    }
  }, [storageAdapter]);

  // Load projects list when user becomes authenticated or storage adapter changes
  const loadProjects = useCallback(async () => {
    if (!isAuthenticated) return;
    setIsLoading(true);
    setError(null);
    try {
      const list = await storageAdapter.getProjects();
      if (list.length > 0 || !isOfflineSessionRef.current) {
        setProjects(list);
      }

      // Determine target project ID to select on initialization (prefer query param from hash if present)
      const parsedInitial = parseHash(window.location.hash);
      const targetProjectId = parsedInitial.projectId || localStorage.getItem('expense_active_project_id');
      let found = targetProjectId ? list.find(p => p.id === targetProjectId) : undefined;
      if (!found && list.length > 0) {
        found = list[0];
      }
      if (found) {
        // Spread a fresh object reference so downstream activeProject effects refresh cleanly after reconnect
        setActiveProject({ ...found });
        setCurrentView('dashboard');
        localStorage.setItem('expense_active_project_id', found.id);
        if (
          !window.location.hash ||
          window.location.hash === '#/' ||
          window.location.hash === '#' ||
          window.location.hash.startsWith('#/dashboard') ||
          window.location.hash.startsWith('#/projects')
        ) {
          const targetMonth = parsedInitial.month || getCurrentLocalMonth();
          window.history.replaceState(null, '', `#/month/${targetMonth}`);
        }
      } else if (!isRecoveringSessionRef.current && !isOfflineSessionRef.current) {
        setActiveProject(null);
        setCurrentView('project-selector');
        localStorage.removeItem('expense_active_project_id');
        window.history.replaceState(null, '', `#/month/${getCurrentLocalMonth()}`);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load projects');
    } finally {
      setIsLoading(false);
      setIsProjectsLoaded(true);
    }
  }, [isAuthenticated, storageAdapter]);

  useEffect(() => {
    if (authIsLoading || isRecoveringSession) return;
    if (isAuthenticated) {
      setIsLoading(true);
      void loadProjects();
    } else if (!isOfflineSessionRef.current) {
      setProjects([]);
      setActiveProject(null);
      setCurrentView('project-selector');
      setIsLoading(false);
      setIsProjectsLoaded(false);
    }
  }, [isAuthenticated, authIsLoading, isRecoveringSession, loadProjects]);

  // Soft-refetch projects & active workspace data when recovering from an offline session (never window.location.reload)
  const prevOfflineSessionRef = useRef<boolean>(isOfflineSession);
  useEffect(() => {
    const wasOffline = prevOfflineSessionRef.current;
    prevOfflineSessionRef.current = isOfflineSession;
    if (
      wasOffline &&
      !isOfflineSession &&
      isAuthenticated &&
      !authIsLoading &&
      !isRecoveringSession
    ) {
      storageAdapter.invalidateCache?.();
      void loadProjects();
    }
  }, [
    isOfflineSession,
    isAuthenticated,
    authIsLoading,
    isRecoveringSession,
    storageAdapter,
    loadProjects,
  ]);

  const selectProject = (projectId: string | null) => {
    if (!projectId) {
      if (projects.length > 0) {
        const fallback = projects[0];
        setActiveProject(fallback);
        setCurrentView('dashboard');
        localStorage.setItem('expense_active_project_id', fallback.id);
      } else {
        setActiveProject(null);
        setCurrentView('project-selector');
        localStorage.removeItem('expense_active_project_id');
      }
      return;
    }
    const found = projects.find(p => p.id === projectId);
    if (found) {
      const isSwitchingProject = activeProject && activeProject.id !== projectId;
      setActiveProject(found);
      setCurrentView('dashboard');
      localStorage.setItem('expense_active_project_id', projectId);
      if (isSwitchingProject) {
        const hash = window.location.hash || '';
        if (hash.includes('/category/') || hash.includes('/bucket/')) {
          window.location.hash = `#/month/${getCurrentLocalMonth()}`;
        }
      }
    } else if (projects.length === 0) {
      // Cold-load before loadProjects() resolves: persist requested projectId so loadProjects() picks it up
      localStorage.setItem('expense_active_project_id', projectId);
    } else {
      // Stale ?project= query param: keep existing workspace rather than trapping user on empty prompt
      const fallback = activeProject || projects[0];
      setActiveProject(fallback);
      setCurrentView('dashboard');
      localStorage.setItem('expense_active_project_id', fallback.id);
    }
  };

  const createNewProject = async (name: string): Promise<Project> => {
    setIsLoading(true);
    setError(null);
    try {
      const newProj = await storageAdapter.createProject(name);
      const updatedList = await storageAdapter.getProjects();
      setProjects(updatedList);
      setActiveProject(newProj);
      setCurrentView('dashboard');
      localStorage.setItem('expense_active_project_id', newProj.id);
      window.location.hash = `#/month/${getCurrentLocalMonth()}`;
      return newProj;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const renameProject = async (projectId: string, newName: string): Promise<Project> => {
    const trimmed = newName.trim();
    if (!trimmed) {
      throw new Error('Workspace name cannot be empty');
    }
    const existing = projects.find(p => p.id === projectId);
    const saved = await storageAdapter.saveProject({
      ...(existing || { id: projectId, name: trimmed }),
      name: trimmed,
    });
    const updatedList = await storageAdapter.getProjects();
    setProjects(updatedList);
    if (activeProject?.id === projectId) {
      setActiveProject(saved);
    }
    return saved;
  };

  const deleteProjectById = async (projectId: string): Promise<void> => {
    await storageAdapter.deleteProject(projectId);
    const remaining = await storageAdapter.getProjects();
    setProjects(remaining);

    if (activeProject?.id === projectId) {
      if (remaining.length > 0) {
        const next = remaining[0];
        setActiveProject(next);
        setCurrentView('dashboard');
        localStorage.setItem('expense_active_project_id', next.id);
      } else {
        setActiveProject(null);
        setCurrentView('project-selector');
        localStorage.removeItem('expense_active_project_id');
      }
    }
  };

  return (
    <AppContext.Provider
      value={{
        projects,
        activeProject,
        currentView,
        isLoading,
        isProjectsLoaded,
        error,
        storageAdapter,
        loadProjects,
        selectProject,
        createNewProject,
        renameProject,
        deleteProjectById,
        setCurrentView,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within an AppProvider');
  return context;
};
