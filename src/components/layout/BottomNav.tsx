import React, { useState, useEffect } from 'react';
import {
  LayoutDashboard,
  Receipt,
  Plus,
  Target,
  MoreHorizontal,
  BarChart3,
  FileText,
  Settings,
  X,
} from 'lucide-react';
import { motion, AnimatePresence, LayoutGroup, useReducedMotion } from 'framer-motion';
import { useNavigation } from '../../hooks/useNavigation';
import { getCurrentLocalMonth } from '../../utils/navigation';
import { spring } from '../../theme/motion';

interface BottomNavProps {
  onOpenAddTxn: () => void;
  isLockedMonth?: boolean;
  totalReviewCount?: number;
  className?: string;
}

export const BottomNav: React.FC<BottomNavProps> = ({
  onOpenAddTxn,
  isLockedMonth = false,
  totalReviewCount = 0,
  className = '',
}) => {
  const { currentRoute, navigate } = useNavigation();
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const prefersReduced = useReducedMotion();

  const activeMonth = currentRoute.month || getCurrentLocalMonth();
  const isOverview =
    currentRoute.view === 'overview' ||
    currentRoute.view === 'bucket' ||
    currentRoute.view === 'category';
  const activeTab: 'overview' | 'transactions' | 'budgets' | 'more' = showMoreMenu
    ? 'more'
    : isOverview
    ? 'overview'
    : currentRoute.view === 'transactions'
    ? 'transactions'
    : currentRoute.view === 'budgets'
    ? 'budgets'
    : 'more';
  const indicatorTransition = prefersReduced ? { duration: 0 } : spring;

  // Guardrail G2: Close drawer on Escape with stopPropagation so NavigationContext.goBack() does not fire
  useEffect(() => {
    if (!showMoreMenu) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setShowMoreMenu(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [showMoreMenu]);

  return (
    <>
      <nav
        data-testid="bottom-nav"
        className={`print:hidden md:hidden fixed bottom-0 left-0 right-0 z-40 bg-background/90 backdrop-blur-2xl border-t border-border/40 px-2 pt-1 pb-[max(env(safe-area-inset-bottom),0.5rem)] shadow-lg ${className}`}
        aria-label="Mobile Navigation"
      >
        <LayoutGroup id="bottom-nav">
          <div className="flex items-center justify-around h-14">
            {/* 1. Overview */}
            <button
              type="button"
              data-testid="bottom-nav-overview"
              onClick={() => {
                setShowMoreMenu(false);
                navigate(`#/month/${activeMonth}`);
              }}
              className={`relative flex flex-col items-center justify-center flex-1 py-1 text-label font-medium transition-colors ${
                activeTab === 'overview' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {activeTab === 'overview' && (
                <motion.span
                  layoutId="bottom-nav-active-bar"
                  aria-hidden="true"
                  transition={indicatorTransition}
                  className="pointer-events-none absolute -top-1 w-7 h-[2px] rounded-full bg-[hsl(var(--gold))]"
                />
              )}
              <LayoutDashboard className={`w-5 h-5 mb-0.5 ${activeTab === 'overview' ? 'text-[hsl(var(--gold))]' : ''}`} />
              <span>Overview</span>
            </button>

            {/* 2. Transactions */}
            <button
              type="button"
              data-testid="bottom-nav-transactions"
              onClick={() => {
                setShowMoreMenu(false);
                navigate(`#/transactions?month=${activeMonth}`);
              }}
              className={`relative flex flex-col items-center justify-center flex-1 py-1 text-label font-medium transition-colors ${
                activeTab === 'transactions'
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {activeTab === 'transactions' && (
                <motion.span
                  layoutId="bottom-nav-active-bar"
                  aria-hidden="true"
                  transition={indicatorTransition}
                  className="pointer-events-none absolute -top-1 w-7 h-[2px] rounded-full bg-[hsl(var(--gold))]"
                />
              )}
              <span className="relative inline-flex">
                <Receipt
                  className={`w-5 h-5 mb-0.5 ${
                    activeTab === 'transactions' ? 'text-[hsl(var(--gold))]' : ''
                  }`}
                />
                {totalReviewCount > 0 && (
                  <span
                    data-testid="bottom-nav-review-badge"
                    className="absolute -top-1 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-warning text-background text-[10px] font-bold inline-flex items-center justify-center tabular-nums num"
                  >
                    {totalReviewCount > 99 ? '99+' : totalReviewCount}
                  </span>
                )}
              </span>
              <span>Txns</span>
            </button>

            {/* 3. Center Quick Add Button */}
            <div className="flex-1 flex justify-center -mt-4">
              <motion.button
                type="button"
                data-testid="bottom-nav-add"
                disabled={isLockedMonth}
                whileTap={prefersReduced || isLockedMonth ? undefined : { scale: 0.92 }}
                onClick={() => {
                  if (!isLockedMonth) onOpenAddTxn();
                }}
                className={`w-11 h-11 rounded-full bg-primary text-primary-foreground border border-[hsl(var(--gold)/0.35)] flex items-center justify-center shadow-[0_4px_18px_-4px_hsl(var(--gold-bright)/0.35)] transition-opacity ${
                  isLockedMonth
                    ? 'opacity-50 cursor-not-allowed'
                    : 'hover:opacity-90'
                }`}
                aria-label={isLockedMonth ? 'Month is locked' : 'Add Transaction'}
                title={isLockedMonth ? 'Month is locked' : 'Add Transaction'}
              >
                <Plus className="w-5 h-5 stroke-[2.2]" />
              </motion.button>
            </div>

            {/* 4. Budgets */}
            <button
              type="button"
              data-testid="bottom-nav-budgets"
              onClick={() => {
                setShowMoreMenu(false);
                navigate(`#/budgets?month=${activeMonth}`);
              }}
              className={`relative flex flex-col items-center justify-center flex-1 py-1 text-label font-medium transition-colors ${
                activeTab === 'budgets'
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {activeTab === 'budgets' && (
                <motion.span
                  layoutId="bottom-nav-active-bar"
                  aria-hidden="true"
                  transition={indicatorTransition}
                  className="pointer-events-none absolute -top-1 w-7 h-[2px] rounded-full bg-[hsl(var(--gold))]"
                />
              )}
              <Target
                className={`w-5 h-5 mb-0.5 ${
                  activeTab === 'budgets' ? 'text-[hsl(var(--gold))]' : ''
                }`}
              />
              <span>Budgets</span>
            </button>

            {/* 5. More */}
            <button
              type="button"
              data-testid="bottom-nav-more"
              aria-expanded={showMoreMenu}
              onClick={() => setShowMoreMenu(prev => !prev)}
              className={`relative flex flex-col items-center justify-center flex-1 py-1 text-label font-medium transition-colors ${
                activeTab === 'more'
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {activeTab === 'more' && (
                <motion.span
                  layoutId="bottom-nav-active-bar"
                  aria-hidden="true"
                  transition={indicatorTransition}
                  className="pointer-events-none absolute -top-1 w-7 h-[2px] rounded-full bg-[hsl(var(--gold))]"
                />
              )}
              <MoreHorizontal className={`w-5 h-5 mb-0.5 ${activeTab === 'more' ? 'text-[hsl(var(--gold))]' : ''}`} />
              <span>More</span>
            </button>
          </div>
        </LayoutGroup>
      </nav>

      {/* Slide-up "More" Drawer for Mobile */}
      <AnimatePresence>
        {showMoreMenu && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowMoreMenu(false)}
              className="print:hidden md:hidden fixed inset-0 z-40 bg-background/60 backdrop-blur-sm"
            />
            <motion.div
              data-testid="mobile-more-drawer"
              data-popover="true"
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 250 }}
              className="print:hidden md:hidden fixed bottom-16 left-0 right-0 z-50 bg-card border-t border-border rounded-t-[14px] p-4 shadow-2xl space-y-2"
            >
              <div className="flex items-center justify-between pb-2 border-b border-border/60">
                <span className="text-eyebrow uppercase text-muted-foreground">More Views</span>
                <button
                  type="button"
                  aria-label="Close More menu"
                  onClick={() => setShowMoreMenu(false)}
                  className="p-1 rounded-[8px] text-muted-foreground hover:text-foreground"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-1">
                <button
                  type="button"
                  data-testid="drawer-nav-trends"
                  onClick={() => {
                    setShowMoreMenu(false);
                    navigate(`#/trends?month=${activeMonth}`);
                  }}
                  className={`flex flex-col items-center justify-center p-3 rounded-[10px] text-label font-semibold gap-1.5 transition-colors ${
                    currentRoute.view === 'trends'
                      ? 'bg-surface2 border border-border text-foreground'
                      : 'bg-surface2/50 hover:bg-surface2 border border-transparent text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <BarChart3 className="w-5 h-5 text-foreground" />
                  <span>Trends</span>
                </button>
                <button
                  type="button"
                  data-testid="drawer-nav-reports"
                  onClick={() => {
                    setShowMoreMenu(false);
                    navigate(`#/reports?month=${activeMonth}`);
                  }}
                  className={`flex flex-col items-center justify-center p-3 rounded-[10px] text-label font-semibold gap-1.5 transition-colors ${
                    currentRoute.view === 'reports'
                      ? 'bg-surface2 border border-border text-foreground'
                      : 'bg-surface2/50 hover:bg-surface2 border border-transparent text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <FileText className="w-5 h-5 text-foreground" />
                  <span>Reports</span>
                </button>
                <button
                  type="button"
                  data-testid="drawer-nav-settings"
                  onClick={() => {
                    setShowMoreMenu(false);
                    navigate(`#/settings?month=${activeMonth}`);
                  }}
                  className={`flex flex-col items-center justify-center p-3 rounded-[10px] text-label font-semibold gap-1.5 transition-colors ${
                    currentRoute.view === 'settings'
                      ? 'bg-surface2 border border-border text-foreground'
                      : 'bg-surface2/50 hover:bg-surface2 border border-transparent text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Settings className="w-5 h-5 text-foreground" />
                  <span>Settings</span>
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
};
