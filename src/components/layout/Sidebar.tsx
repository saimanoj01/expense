import React, { useState, useEffect, useRef } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import {
  LayoutDashboard,
  Receipt,
  Target,
  BarChart3,
  FileText,
  Settings,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Check,
  FolderPlus,
  Plus,
  Search,
  Sun,
  Moon,
  LogOut,
} from 'lucide-react';
import { useNavigation } from '../../hooks/useNavigation';
import { getCurrentLocalMonth } from '../../utils/navigation';
import { dur, ease, spring } from '../../theme/motion';
import type { Project } from '../../services/storage';

interface UserProfile {
  name?: string;
  email?: string;
  picture?: string;
}

export interface SidebarProps {
  user?: UserProfile | null;
  isMockMode?: boolean;
  activeProject: Project | null;
  projects?: Project[];
  onSelectProject?: (projectId: string) => void;
  onOpenCreateProject?: () => void;
  theme?: 'light' | 'dark';
  toggleTheme?: () => void;
  onOpenCommandPalette?: () => void;
  logout?: () => void;
  onOpenAddTxn: () => void;
  isLockedMonth?: boolean;
  totalReviewCount?: number;
  className?: string;
}

export const Sidebar: React.FC<SidebarProps> = ({
  user,
  isMockMode = false,
  activeProject,
  projects = [],
  onSelectProject,
  onOpenCreateProject,
  theme = 'dark',
  toggleTheme,
  onOpenCommandPalette,
  logout,
  onOpenAddTxn,
  isLockedMonth = false,
  totalReviewCount = 0,
  className = '',
}) => {
  const { currentRoute, navigate } = useNavigation();
  const prefersReduced = useReducedMotion();
  const pillTransition = prefersReduced ? { duration: 0 } : spring;

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('expense_sidebar_collapsed') === 'true';
    } catch {
      return false;
    }
  });

  const [showWorkspaceMenu, setShowWorkspaceMenu] = useState(false);
  const workspaceMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem('expense_sidebar_collapsed', String(collapsed));
    } catch {
      // Ignore localStorage failure
    }
    if (collapsed) {
      setShowWorkspaceMenu(false);
    }
  }, [collapsed]);

  // Guardrail G2: Close workspace popover on outside click or Escape (with stopPropagation so goBack doesn't fire)
  useEffect(() => {
    if (!showWorkspaceMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        workspaceMenuRef.current &&
        !workspaceMenuRef.current.contains(e.target as Node)
      ) {
        setShowWorkspaceMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setShowWorkspaceMenu(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [showWorkspaceMenu]);

  const activeMonth = currentRoute.month || getCurrentLocalMonth();

  const navItems = [
    {
      id: 'overview',
      label: 'Overview',
      icon: LayoutDashboard,
      route: `#/month/${activeMonth}`,
      isActive:
        currentRoute.view === 'overview' ||
        currentRoute.view === 'bucket' ||
        currentRoute.view === 'category',
    },
    {
      id: 'transactions',
      label: 'Transactions',
      icon: Receipt,
      route: `#/transactions?month=${activeMonth}`,
      isActive: currentRoute.view === 'transactions',
    },
    {
      id: 'budgets',
      label: 'Budgets',
      icon: Target,
      route: `#/budgets?month=${activeMonth}`,
      isActive: currentRoute.view === 'budgets',
    },
    {
      id: 'trends',
      label: 'Trends',
      icon: BarChart3,
      route: `#/trends?month=${activeMonth}`,
      isActive: currentRoute.view === 'trends',
    },
    {
      id: 'reports',
      label: 'Reports',
      icon: FileText,
      route: `#/reports?month=${activeMonth}`,
      isActive: currentRoute.view === 'reports',
    },
  ];

  const canOpenWorkspaceMenu = Boolean(onSelectProject || onOpenCreateProject);

  return (
    <motion.aside
      data-testid="sidebar"
      initial={false}
      animate={{ width: collapsed ? 64 : 244 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className={`print:hidden hidden md:flex flex-col shrink-0 border-r border-border bg-background z-30 select-none ${className}`}
    >
      {/* Top Workspace Header + Quick Add '+' + Collapse Toggle */}
      <div
        ref={workspaceMenuRef}
        className="relative h-14 flex items-center justify-between gap-1 px-2 border-b border-border"
      >
        <div
          className={`flex items-center gap-1 min-w-0 flex-1 ${
            collapsed ? 'hidden' : ''
          }`}
        >
          {canOpenWorkspaceMenu ? (
            <button
              type="button"
              data-testid="sidebar-workspace-trigger"
              aria-expanded={showWorkspaceMenu}
              aria-haspopup="menu"
              onClick={() => setShowWorkspaceMenu(prev => !prev)}
              className="group w-full h-9 px-0.5 rounded-[10px] hover:bg-surface2 transition-colors flex items-center justify-between gap-0.5 min-w-0 text-left focus-visible:ring-2 ring-ring/40"
            >
              <span
                data-testid="project-selector"
                className="text-body font-semibold text-foreground truncate"
              >
                {activeProject?.name || 'Workspace'}
              </span>
              <ChevronsUpDown className="hidden group-hover:block group-focus-visible:block group-aria-expanded:block w-3.5 h-3.5 text-muted-foreground shrink-0" />
            </button>
          ) : (
            <span
              data-testid="project-selector"
              className="text-body font-semibold text-foreground truncate px-1.5"
            >
              {activeProject?.name || 'Workspace'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {activeProject && (
            <button
              type="button"
              data-testid="sidebar-add-txn-btn"
              disabled={isLockedMonth}
              onClick={() => {
                if (!isLockedMonth) onOpenAddTxn();
              }}
              className={`w-7 h-7 rounded-[8px] flex items-center justify-center bg-surface2 text-foreground border border-border transition-colors focus-visible:ring-2 ring-ring/40 ${
                isLockedMonth
                  ? 'opacity-50 cursor-not-allowed'
                  : 'hover:bg-secondary'
              }`}
              title={isLockedMonth ? 'Month is locked' : 'Add Transaction (N)'}
              aria-label="Add Transaction"
            >
              <Plus className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            data-testid="sidebar-toggle-btn"
            onClick={() => setCollapsed(prev => !prev)}
            className={`w-7 h-7 rounded-[8px] items-center justify-center text-muted-foreground hover:text-foreground hover:bg-surface2 transition-colors focus-visible:ring-2 ring-ring/40 ${
              collapsed ? 'hidden' : 'inline-flex'
            }`}
            title="Collapse Sidebar"
            aria-label="Collapse Sidebar"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
        </div>

        {/* Workspace Switcher Floating Popover (Guardrail G2: data-popover="true") */}
        <AnimatePresence>
          {showWorkspaceMenu && !collapsed && (
            <motion.div
              data-testid="workspace-switcher-popover"
              data-popover="true"
              role="menu"
              initial={prefersReduced ? false : { opacity: 0.01, scale: 0.96, y: -4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={prefersReduced ? undefined : { opacity: 0, scale: 0.96, y: -4 }}
              transition={{ duration: dur.micro, ease }}
              className="origin-top absolute left-2.5 right-2.5 top-[52px] z-50 rounded-[12px] bg-popover border border-border shadow-xl p-1.5 space-y-1 overflow-hidden"
            >
              <div className="px-2 py-1 text-eyebrow uppercase text-muted-foreground">
                Workspaces
              </div>
              <div className="max-h-48 overflow-y-auto custom-scrollbar space-y-0.5">
                {projects.map(p => {
                  const isSelected = p.id === activeProject?.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="menuitem"
                      data-testid={`workspace-option-${p.id}`}
                      onClick={() => {
                        setShowWorkspaceMenu(false);
                        if (!isSelected) {
                          onSelectProject?.(p.id);
                        }
                      }}
                      className={`w-full h-9 px-2.5 rounded-[8px] flex items-center justify-between gap-2 text-body transition-colors ${
                        isSelected
                          ? 'bg-surface2 text-foreground font-medium'
                          : 'text-muted-foreground hover:text-foreground hover:bg-surface2/60'
                      }`}
                    >
                      <span className="truncate">{p.name}</span>
                      {isSelected && <Check className="w-3.5 h-3.5 text-[hsl(var(--gold))] shrink-0" />}
                    </button>
                  );
                })}
              </div>

              {onOpenCreateProject && (
                <div className="pt-1 border-t border-border/60">
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="sidebar-new-workspace-btn"
                    onClick={() => {
                      setShowWorkspaceMenu(false);
                      onOpenCreateProject();
                    }}
                    className="w-full h-9 px-2.5 rounded-[8px] flex items-center gap-2 text-label font-medium text-foreground hover:bg-surface2 transition-colors"
                  >
                    <FolderPlus className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                    <span>New Workspace…</span>
                  </button>
                </div>
              )}
              <span
                aria-hidden="true"
                className="nidhi-gold-hairline pointer-events-none absolute inset-x-3 top-0 h-px !mt-0"
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <LayoutGroup id="sidebar-nav">
        {/* Primary Navigation Items (36px rows) */}
        <nav className="flex-1 px-2.5 py-3 space-y-1 overflow-y-auto custom-scrollbar">
          {activeProject &&
            navItems.map(item => {
              const Icon = item.icon;
              const showReviewBadge = item.id === 'transactions' && totalReviewCount > 0;
              const badgeText = totalReviewCount > 99 ? '99+' : String(totalReviewCount);
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`nav-item-${item.id}`}
                  onClick={() => navigate(item.route)}
                  className={`relative w-full h-9 flex items-center gap-3 px-2.5 rounded-[10px] text-body font-medium transition-colors focus-visible:ring-2 ring-ring/40 ${
                    item.isActive
                      ? 'text-foreground'
                      : 'text-muted-foreground hover:text-foreground hover:bg-surface2/60'
                  } ${collapsed ? 'justify-center px-0' : ''}`}
                  title={
                    collapsed
                      ? showReviewBadge
                        ? `${item.label} (${totalReviewCount} needs review)`
                        : item.label
                      : undefined
                  }
                >
                  {item.isActive && (
                    <motion.span
                      layoutId="sidebar-active-pill"
                      aria-hidden="true"
                      transition={pillTransition}
                      className="pointer-events-none absolute inset-0 rounded-[10px] bg-surface2 border border-[hsl(var(--gold)/0.22)] z-0"
                    >
                      <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-[hsl(var(--gold))]" />
                    </motion.span>
                  )}
                  <Icon
                    className={`relative z-10 w-4 h-4 shrink-0 ${
                      item.isActive ? 'text-[hsl(var(--gold))]' : ''
                    }`}
                  />
                  {!collapsed && <span className="relative z-10 truncate">{item.label}</span>}
                  {showReviewBadge &&
                    (collapsed ? (
                      <span
                        data-testid="sidebar-review-badge"
                        className="absolute top-1 right-1.5 z-10 min-w-[14px] h-[14px] px-0.5 rounded-full bg-warning text-background text-[9px] font-bold flex items-center justify-center leading-none tabular-nums"
                      >
                        {badgeText}
                      </span>
                    ) : (
                      <span
                        data-testid="sidebar-review-badge"
                        className="relative z-10 ml-auto px-1.5 py-0.5 rounded-full bg-warning/20 text-warning text-[10px] font-bold leading-none tabular-nums shrink-0"
                      >
                        {badgeText}
                      </span>
                    ))}
                </button>
              );
            })}
        </nav>

        {/* Bottom Cluster: Search ⌘K, Settings, Theme, User & Logout */}
        <div className="px-2.5 py-2.5 border-t border-border space-y-1">
          {activeProject && onOpenCommandPalette && (
            <button
              type="button"
              data-testid="command-palette-trigger"
              onClick={onOpenCommandPalette}
              className={`w-full h-9 flex items-center justify-between px-2.5 rounded-[10px] text-body text-muted-foreground hover:text-foreground hover:bg-surface2/60 transition-colors focus-visible:ring-2 ring-ring/40 ${
                collapsed ? 'justify-center px-0' : ''
              }`}
              title="Search or jump to (⌘K)"
            >
              <span className="flex items-center gap-3 truncate">
                <Search className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate">Search</span>}
              </span>
              {!collapsed && (
                <kbd className="px-1.5 py-0.5 text-label rounded bg-surface2 text-muted-foreground border border-border">
                  ⌘K
                </kbd>
              )}
            </button>
          )}

          {activeProject && (
            <button
              type="button"
              data-testid="nav-item-settings"
              onClick={() => navigate(`#/settings?month=${activeMonth}`)}
              className={`relative w-full h-9 flex items-center gap-3 px-2.5 rounded-[10px] text-body font-medium transition-colors focus-visible:ring-2 ring-ring/40 ${
                currentRoute.view === 'settings'
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground hover:bg-surface2/60'
              } ${collapsed ? 'justify-center px-0' : ''}`}
              title={collapsed ? 'Settings' : undefined}
            >
              {currentRoute.view === 'settings' && (
                <motion.span
                  layoutId="sidebar-active-pill"
                  aria-hidden="true"
                  transition={pillTransition}
                  className="pointer-events-none absolute inset-0 rounded-[10px] bg-surface2 border border-[hsl(var(--gold)/0.22)] z-0"
                >
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-[hsl(var(--gold))]" />
                </motion.span>
              )}
              <Settings
                className={`relative z-10 w-4 h-4 shrink-0 ${
                  currentRoute.view === 'settings' ? 'text-[hsl(var(--gold))]' : ''
                }`}
              />
              {!collapsed && <span className="relative z-10 truncate">Settings</span>}
            </button>
          )}

        <div
          className={`pt-2 mt-1 border-t border-border/60 flex items-center ${
            collapsed ? 'flex-col gap-1.5' : 'justify-between gap-1.5 px-1'
          }`}
        >
          {!collapsed && user && (
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <div className="w-7 h-7 rounded-full bg-surface2 border border-border text-foreground flex items-center justify-center font-semibold text-label shrink-0">
                {user.name?.charAt(0) || 'U'}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-label font-medium text-foreground truncate">
                  {user.name || 'User'}
                </div>
                {isMockMode ? (
                  <span
                    data-testid="mock-banner"
                    className="mock-mode-banner text-label text-muted-foreground truncate block"
                    title="Demo data (Mock Mode)"
                  >
                    Mock Mode
                  </span>
                ) : (
                  user.email && (
                    <div className="text-label text-muted-foreground truncate">
                      {user.email}
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          <div className="flex items-center gap-0.5 shrink-0">
            {toggleTheme && (
              <button
                type="button"
                onClick={toggleTheme}
                data-testid="theme-toggle-btn"
                className="w-7 h-7 rounded-[8px] flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-surface2 transition-colors focus-visible:ring-2 ring-ring/40"
                title="Toggle Light/Dark Theme"
                aria-label="Toggle Light/Dark Theme"
              >
                {theme === 'dark' ? (
                  <Sun className="w-4 h-4" />
                ) : (
                  <Moon className="w-4 h-4" />
                )}
              </button>
            )}

            {user && logout && (
              <button
                type="button"
                onClick={logout}
                data-testid="logout-btn"
                className="w-7 h-7 rounded-[8px] flex items-center justify-center text-muted-foreground hover:text-negative hover:bg-negative/10 transition-colors focus-visible:ring-2 ring-ring/40"
                title="Logout"
                aria-label="Logout"
              >
                <LogOut className="w-4 h-4" />
              </button>
            )}
          </div>

          {collapsed && (
            <button
              type="button"
              data-testid="sidebar-expand-btn"
              onClick={() => setCollapsed(false)}
              className="w-8 h-8 rounded-[10px] flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-surface2 transition-colors focus-visible:ring-2 ring-ring/40"
              title="Expand Sidebar"
              aria-label="Expand Sidebar"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
      </LayoutGroup>
    </motion.aside>
  );
};
