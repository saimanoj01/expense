import { useState, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
import { AnimatePresence, LayoutGroup, motion, MotionConfig, useReducedMotion } from 'framer-motion';
import { Loader2, WifiOff } from 'lucide-react';
import { dur, ease, vaultContainer, vaultItem } from './theme/motion';
import { LotusEmblem } from './components/motion/LotusEmblem';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AppProvider, useApp } from './context/AppContext';
import { useNavigation } from './hooks/useNavigation';
import { getCurrentLocalMonth } from './utils/navigation';
import { getLocalTodayDate, isRefundTransaction } from './utils/metrics';
import { bucketSource, deriveCategoryBucket, suggestSpendingBucket } from './utils/categorizer';
import { cleanBudgetsForSave } from './utils/budgetPlanning';
import { Transaction, SpendingBucket, Category, Project, MonthlyLock, IngestState, DEFAULT_CATEGORIES } from './services/storage';
import { NavigationProvider } from './context/NavigationContext';
import { PageHeader } from './components/layout/PageHeader';
import { Sidebar } from './components/layout/Sidebar';
import { BottomNav } from './components/layout/BottomNav';
import { CommandPalette } from './components/common/CommandPalette';
import { generateSampleData } from './utils/sampleDataGenerator';
import { buildTransactionsCsvExport } from './utils/csv';
import {
  buildWorkspaceSnapshot,
  clearWorkspaceData,
  downloadWorkspaceSnapshotJson,
  isSyncTimestampStale,
  resolveLatestSyncAt,
  slugifyWorkspaceName,
  triggerFileDownload,
} from './utils/workspacePortability';

// Layout & UI
import { AppLayout } from './components/layout/AppLayout';
import { Navbar } from './components/layout/Navbar';

// Dashboard & Drill-down Views
import { Level1MonthOverview } from './components/dashboard/Level1MonthOverview';
import { Level2BucketView } from './components/dashboard/Level2BucketView';
import { Level3CategoryView } from './components/dashboard/Level3CategoryView';

// Lazy-loaded Secondary Workspaces (Code-splitting)
const BudgetsView = lazy(() => import('./components/views/BudgetsView'));
const TrendsView = lazy(() => import('./components/views/TrendsView'));
const ReportsView = lazy(() => import('./components/views/ReportsView'));
const SettingsView = lazy(() => import('./components/views/SettingsView'));
const TransactionsView = lazy(() => import('./components/views/TransactionsView'));

// Modals
import { ModalHost } from './components/modals/ModalHost';

// Hooks
import { useTransactions } from './hooks/useTransactions';
import { useBudgets } from './hooks/useBudgets';
import { useCsvImport } from './hooks/useCsvImport';
import { showToast } from './utils/toast';
import { isTransactionNeedsReview, isTransactionPending } from './utils/transactionTaxonomy';

const VISIBILITY_REFRESH_WINDOW_MS = 5 * 60 * 1000;

function isStoredGoogleTokenMissingOrExpiringSoon(): boolean {
  try {
    const currentToken = localStorage.getItem('expense_google_token');
    if (!currentToken || currentToken.trim() === '') return true;
    const raw = localStorage.getItem('expense_google_token_expires_at');
    if (!raw) return true;
    let expiresAt: number | null = null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { token?: string; expiresAt?: number };
      if (parsed.token && parsed.token !== currentToken) return true;
      if (typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)) {
        expiresAt = parsed.expiresAt;
      }
    } else {
      const legacy = Number(raw);
      if (Number.isFinite(legacy) && legacy > 0) {
        expiresAt = legacy;
      }
    }
    if (expiresAt === null) return true;
    return expiresAt - Date.now() <= VISIBILITY_REFRESH_WINDOW_MS;
  } catch {
    return true;
  }
}

interface MainRouterProps {
  activeProject: Project;
  projects: Project[];
  storageAdapter: ReturnType<typeof useApp>['storageAdapter'];
  selectProject: (projectId: string | null) => void;
  renameProject: (projectId: string, newName: string) => Promise<Project>;
  deleteProjectById: (projectId: string) => Promise<void>;
  refreshProjectData: (options?: { forceRemote?: boolean; silent?: boolean }) => Promise<void>;
  isRefreshing?: boolean;
  lastSyncAt?: string | null;
  isSyncStale?: boolean;
  setShowCreateModal: (v: boolean) => void;
  txnHooks: ReturnType<typeof useTransactions>;
  budgetHooks: ReturnType<typeof useBudgets>;
  csvHooks: ReturnType<typeof useCsvImport>;
  isCurrentMonthLocked: boolean;
  locks: MonthlyLock[];
  selectedTxnIds: Set<string>;
  setSelectedTxnIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  toggleSelectTxn: (id: string) => void;
  rangeSelectTxns: (ids: string[], select: boolean) => void;
  toggleSelectAllTxns: (visibleIds: string[]) => void;
  clearSelectedTxns: () => void;
  handleOpenAddTxn: (defaultType?: 'income' | 'expense' | 'transfer') => void;
  handleEditTxn: (txn: Transaction) => void;
  handleLockCurrentMonth: () => Promise<void>;
  handleUnlockCurrentMonth: () => Promise<void>;
  setShowCategoryManagerModal: (v: boolean) => void;
  setShowBulkDeleteConfirmModal: (v: boolean) => void;
  setShowShareModal: (v: boolean) => void;
  theme?: 'light' | 'dark';
  setTheme?: React.Dispatch<React.SetStateAction<'light' | 'dark'>>;
  isMockMode?: boolean;
  authPersistenceMode?: ReturnType<typeof useAuth>['authPersistenceMode'];
  hasSealedRefreshToken?: boolean;
  isOfflineSession?: boolean;
  user?: ReturnType<typeof useAuth>['user'];
  logout?: () => Promise<void> | void;
  onLoadSampleData?: () => void;
}

function MainRouter({
  activeProject,
  projects,
  storageAdapter,
  selectProject,
  renameProject,
  deleteProjectById,
  refreshProjectData,
  isRefreshing = false,
  lastSyncAt = null,
  isSyncStale = false,
  setShowCreateModal,
  txnHooks,
  budgetHooks,
  csvHooks,
  isCurrentMonthLocked,
  locks,
  selectedTxnIds,
  setSelectedTxnIds,
  toggleSelectTxn,
  rangeSelectTxns,
  toggleSelectAllTxns,
  clearSelectedTxns,
  handleOpenAddTxn,
  handleEditTxn,
  handleLockCurrentMonth,
  handleUnlockCurrentMonth,
  setShowCategoryManagerModal,
  setShowBulkDeleteConfirmModal,
  setShowShareModal,
  theme,
  setTheme,
  isMockMode,
  authPersistenceMode,
  hasSealedRefreshToken,
  isOfflineSession,
  user,
  logout,
  onLoadSampleData
}: MainRouterProps) {
  const { currentRoute, direction } = useNavigation();
  const reducedMotion = useReducedMotion();
  const routeKey =
    currentRoute.view === 'transactions'
      ? 'transactions'
      : `${currentRoute.view}:${currentRoute.bucketId ?? ''}:${currentRoute.categoryId ?? ''}`;
  const headerNode = (
    <PageHeader
      selectedMonth={currentRoute.month || txnHooks.selectedMonth}
      availableMonths={txnHooks.availableMonths}
      onSelectMonth={txnHooks.setSelectedMonth}
      isLockedMonth={isCurrentMonthLocked}
      onLockMonth={handleLockCurrentMonth}
      onUnlockMonth={handleUnlockCurrentMonth}
      onRefresh={
        isMockMode
          ? undefined
          : () => {
              void refreshProjectData({ forceRemote: true });
            }
      }
      isRefreshing={isRefreshing}
      lastSyncAt={lastSyncAt}
      isSyncStale={isSyncStale}
    />
  );

  let screen: React.ReactNode;

  // Level 2: Bucket View
  if (currentRoute.view === 'bucket') {
    const rawBucket = currentRoute.bucketId || 'variable';
    const normalizedBucket: SpendingBucket | 'income' =
      rawBucket === 'variable' ? 'flexible' : (rawBucket as SpendingBucket | 'income');
    screen = (
      <Level2BucketView
        bucketId={normalizedBucket}
        month={currentRoute.month || txnHooks.selectedMonth}
        totalIncome={txnHooks.totalIncome}
        transactions={txnHooks.transactions}
        categories={budgetHooks.categories}
        budgets={budgetHooks.effectiveSavedBudgets}
        activeMonthsCount={budgetHooks.activeMonthsCount}
        isLockedMonth={isCurrentMonthLocked}
        onOpenAddTxn={() => handleOpenAddTxn()}
      />
    );
  } else if (currentRoute.view === 'category') {
    // Level 3: Category View
    screen = (
      <Level3CategoryView
        categoryId={currentRoute.categoryId || 'misc'}
        month={currentRoute.month || txnHooks.selectedMonth}
        transactions={txnHooks.transactions}
        categories={budgetHooks.categories}
        budgets={budgetHooks.effectiveSavedBudgets}
        locks={locks}
        activeMonthsCount={budgetHooks.activeMonthsCount}
        onOpenAddTxn={() => handleOpenAddTxn()}
        onEditTxn={handleEditTxn}
        onDeleteTxn={(id) => txnHooks.handleDeleteTxn(id, () => setSelectedTxnIds(prev => { const n = new Set(prev); n.delete(id); return n; }))}
      />
    );
  } else if (currentRoute.view === 'transactions') {
    // Level 4: Complete Ledger Workspace
    screen = (
      <Suspense fallback={<div className="h-64 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>}>
        <TransactionsView
          month={currentRoute.month || txnHooks.selectedMonth}
          transactions={txnHooks.monthTransactions}
          allTransactions={txnHooks.transactions}
          locks={locks}
          categories={budgetHooks.categories}
          categoryId={currentRoute.categoryId}
          isCategoryTransactions={currentRoute.isCategoryTransactions}
          selectedBucket={txnHooks.selectedBucket}
          selectedTagFilter={txnHooks.selectedTagFilter}
          sortBy={txnHooks.sortBy}
          isLockedMonth={isCurrentMonthLocked}
          selectedTxnIds={selectedTxnIds}
          duplicateTxnIds={txnHooks.duplicateTxnIds}
          availableTags={txnHooks.availableTags}
          onSelectBucket={txnHooks.setSelectedBucket}
          onSelectTagFilter={txnHooks.setSelectedTagFilter}
          onSetSortBy={txnHooks.setSortBy}
          onOpenAddTxn={() => handleOpenAddTxn()}
          onOpenCsvWizard={() => {
            csvHooks.setCsvStep(1);
            csvHooks.setShowCsvWizard(true);
          }}
          onEditTxn={handleEditTxn}
          onDeleteTxn={(id) => txnHooks.handleDeleteTxn(id, () => setSelectedTxnIds(prev => { const n = new Set(prev); n.delete(id); return n; }))}
          onCsvFileUpload={csvHooks.handleCsvFileUpload}
          onToggleSelectTxn={toggleSelectTxn}
          onRangeSelectTxns={rangeSelectTxns}
          onToggleSelectAllTxns={toggleSelectAllTxns}
          onClearSelectedTxns={clearSelectedTxns}
          onRetainOnlyVisibleSelection={(visibleIds) => {
            setSelectedTxnIds(prev => {
              if (prev.size === 0) return prev;
              let changed = false;
              const next = new Set<string>();
              for (const id of prev) {
                if (visibleIds.has(id)) {
                  next.add(id);
                } else {
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }}
          onCategoryChange={(txn, newCatId, newSubCatId) => {
            const allCats = [...DEFAULT_CATEGORIES, ...budgetHooks.categories];
            const isExpOrRef = txn.type === 'expense' || isRefundTransaction(txn);
            const hasUserEditedBucket = Boolean(
              txn.meta?.userEdited?.includes('spendingBucket')
            );
            const nextBucket =
              isExpOrRef && !hasUserEditedBucket
                ? deriveCategoryBucket(
                    txn.description,
                    newCatId,
                    newSubCatId || null,
                    allCats
                  )
                : txn.spendingBucket;
            const autoDerivedBucket = Boolean(
              isExpOrRef && !hasUserEditedBucket && nextBucket !== txn.spendingBucket
            );
            void txnHooks.executeSaveTransaction(
              {
                ...txn,
                category: newCatId,
                subCategory: newSubCatId || null,
                ...(isExpOrRef ? { spendingBucket: nextBucket } : {}),
              },
              true,
              { autoDerivedBucket }
            );
          }}
          onBucketChange={(txn, newBucket) => txnHooks.executeSaveTransaction({ ...txn, spendingBucket: newBucket }, true)}
          onExecuteBulkCategoryUpdate={(selectedIds, catId, subCatId) => txnHooks.handleExecuteBulkCategoryUpdate(selectedIds, catId, subCatId, () => setSelectedTxnIds(new Set()))}
          onExecuteBulkBucketUpdate={(selectedIds, bucket) => txnHooks.handleExecuteBulkBucketUpdate(selectedIds, bucket, () => setSelectedTxnIds(new Set()))}
          onShowBulkDeleteConfirm={setShowBulkDeleteConfirmModal}
          onAddTag={txnHooks.handleAddTagToTxn}
          onRemoveTag={txnHooks.handleRemoveTagFromTxn}
          onExecuteBulkAddTag={(selectedIds, tags) => txnHooks.handleExecuteBulkAddTag(selectedIds, tags, () => setSelectedTxnIds(new Set()))}
          onExecuteBulkRemoveTag={(selectedIds, tag) => txnHooks.handleExecuteBulkRemoveTag(selectedIds, tag, () => setSelectedTxnIds(new Set()))}
          onDismissReview={txnHooks.handleDismissReview}
          onBulkDismissReview={txnHooks.handleBulkDismissReview}
          onApplyMerchantSweep={txnHooks.handleApplyMerchantSweep}
          onBackfillBuckets={txnHooks.backfillSpendingBuckets}
        />
      </Suspense>
    );
  } else if (currentRoute.view === 'budgets') {
    // Secondary: Budgets & Planning Workspace
    screen = (
      <Suspense fallback={<div className="h-64 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>}>
        <BudgetsView
          month={currentRoute.month || txnHooks.selectedMonth}
          categorySummary={budgetHooks.categorySummary}
          piePaths={budgetHooks.piePaths}
          budgetErrors={budgetHooks.budgetErrors}
          budgetDrafts={budgetHooks.budgetDrafts}
          onBudgetInputChange={budgetHooks.handleBudgetInputChange}
          onSaveBudgets={budgetHooks.handleSaveBudgets}
          onDiscardBudgetChanges={budgetHooks.handleDiscardBudgetChanges}
          onApplyBudgetPreset={budgetHooks.handleApplyBudgetPreset}
          onAutoFillFromHistory={budgetHooks.handleAutoFillFromHistory}
          onOpenCategoryManager={() => setShowCategoryManagerModal(true)}
          budgetNotes={budgetHooks.budgetNotes}
          spendingHistory={budgetHooks.spendingHistory}
          onSaveBudgetNote={budgetHooks.handleSaveBudgetNote}
          onDeleteBudgetNote={budgetHooks.handleDeleteBudgetNote}
          isLockedMonth={isCurrentMonthLocked}
          totalBudget={budgetHooks.totalBudget}
          totalSpent={txnHooks.totalExpenses}
          totalIncome={txnHooks.totalIncome}
          flexibleExpenses={txnHooks.flexibleExpenses}
          flexNumber={txnHooks.flexNumber}
          savingsAmount={txnHooks.savingsAmount}
          allTransactions={txnHooks.transactions}
          categories={budgetHooks.categories}
          workingBudgets={
            budgetHooks.isUsingBudgetSnapshot
              ? budgetHooks.effectiveSavedBudgets
              : budgetHooks.workingBudgets
          }
          committedBudgetMap={budgetHooks.committedBudgetMap}
          activeMonthsCount={budgetHooks.activeMonthsCount}
          isDirty={budgetHooks.isDirty}
          dirtyCount={budgetHooks.dirtyCount}
          availableMonths={txnHooks.availableMonths}
          onSelectMonth={txnHooks.setSelectedMonth}
        />
      </Suspense>
    );
  } else if (currentRoute.view === 'trends') {
    // Secondary: Trends & Visual Analytics Workspace
    screen = (
      <Suspense fallback={<div className="h-64 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>}>
        <TrendsView
          month={currentRoute.month || txnHooks.selectedMonth}
          trendDetails={txnHooks.trendDetails}
          categories={budgetHooks.categories}
          transactions={txnHooks.transactions}
          availableMonths={txnHooks.availableMonths}
          onSelectMonth={txnHooks.setSelectedMonth}
        />
      </Suspense>
    );
  } else if (currentRoute.view === 'reports') {
    // Secondary: Reports & Financial Statement Workspace
    screen = (
      <Suspense fallback={<div className="h-64 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>}>
        <ReportsView
          month={currentRoute.month || txnHooks.selectedMonth}
          project={activeProject}
          financials={{
            totalIncome: txnHooks.totalIncome,
            totalExpenses: txnHooks.totalExpenses,
            fixedExpenses: txnHooks.fixedExpenses,
            flexibleExpenses: txnHooks.flexibleExpenses,
            nonMonthlyExpenses: txnHooks.nonMonthlyExpenses,
            savingsAmount: txnHooks.savingsAmount,
            savingsRate: txnHooks.savingsRate,
            totalBudget: budgetHooks.savedTotalBudget
          }}
          categories={budgetHooks.savedCategorySummary}
          rawCategories={budgetHooks.categories}
          transactions={txnHooks.transactions}
          activeMonthsCount={budgetHooks.activeMonthsCount}
          isLocked={isCurrentMonthLocked}
        />
      </Suspense>
    );
  } else if (currentRoute.view === 'settings') {
    // Secondary: Settings & Administration Workspace
    screen = (
      <Suspense fallback={<div className="h-64 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>}>
        <SettingsView
          activeProject={activeProject}
          projects={projects}
          categories={budgetHooks.categories}
          transactions={txnHooks.transactions}
          locks={locks}
          duplicateTxnIds={txnHooks.duplicateTxnIds}
          storageAdapter={storageAdapter}
          isMockMode={isMockMode}
          authPersistenceMode={authPersistenceMode}
          hasSealedRefreshToken={hasSealedRefreshToken}
          isOfflineSession={isOfflineSession}
          user={user}
          onLogout={logout}
          onSelectProject={pId => selectProject(pId)}
          onOpenCreateProject={() => setShowCreateModal(true)}
          onRenameProject={renameProject}
          onDeleteProject={deleteProjectById}
          onWorkspaceDataMutated={() => {
            setSelectedTxnIds(new Set());
            void refreshProjectData();
          }}
          onShareProjectClick={() => setShowShareModal(true)}
          onOpenCategoryManager={() => setShowCategoryManagerModal(true)}
          onOpenCsvWizard={() => {
            csvHooks.setCsvStep(1);
            csvHooks.setShowCsvWizard(true);
          }}
          onLoadSampleData={onLoadSampleData}
          theme={theme || 'dark'}
          onToggleTheme={() => setTheme && setTheme(prev => prev === 'dark' ? 'light' : 'dark')}
        />
      </Suspense>
    );
  } else {
    // Level 1: Month Overview (Default Canonical Route)
    screen = (
      <Level1MonthOverview
        selectedMonth={txnHooks.selectedMonth}
        availableMonths={txnHooks.availableMonths}
        onSelectMonth={txnHooks.setSelectedMonth}
        activeProject={activeProject}
        totalBudget={budgetHooks.savedTotalBudget}
        totalExpenses={txnHooks.totalExpenses}
        totalIncome={txnHooks.totalIncome}
        totalTransfers={txnHooks.totalTransfers}
        fixedExpenses={txnHooks.fixedExpenses}
        flexibleExpenses={txnHooks.flexibleExpenses}
        nonMonthlyExpenses={txnHooks.nonMonthlyExpenses}
        unclassifiedExpenses={txnHooks.unclassifiedExpenses}
        unclassifiedCount={txnHooks.unclassifiedCount}
        flexNumber={txnHooks.flexNumber}
        savingsAmount={txnHooks.savingsAmount}
        savingsRate={txnHooks.savingsRate}
        allTransactions={txnHooks.transactions}
        categories={budgetHooks.categories}
        budgets={budgetHooks.effectiveSavedBudgets}
        categorySummary={budgetHooks.savedCategorySummary}
        duplicateTxnIds={txnHooks.duplicateTxnIds}
        isLockedMonth={isCurrentMonthLocked}
        isSyncStale={isSyncStale}
        isMockMode={isMockMode}
        selectedBucket={txnHooks.selectedBucket}
        onSelectBucket={txnHooks.setSelectedBucket}
        onOpenAddTxn={() => handleOpenAddTxn()}
        onOpenAddIncome={() => handleOpenAddTxn('income')}
        onEditTxn={handleEditTxn}
        onOpenCsvWizard={() => {
          csvHooks.setCsvStep(1);
          csvHooks.setShowCsvWizard(true);
        }}
        onLoadSampleData={onLoadSampleData}
        onLockMonth={handleLockCurrentMonth}
        onClassifyBuckets={() => {
          const map: Record<string, SpendingBucket> = {};
          txnHooks.monthTransactions.forEach(t => {
            if (t.type === 'expense' && bucketSource(t, budgetHooks.categories) === 'fallback') {
              map[t.id] = suggestSpendingBucket(t.description, t.category);
            }
          });
          txnHooks.backfillSpendingBuckets(map);
        }}
        isCanonicalOverview={true}
      />
    );
  }

  return (
    <LayoutGroup id="drill">
      {headerNode}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={routeKey}
          initial={
            reducedMotion
              ? { opacity: 1, x: 0 }
              : { opacity: 0, x: direction > 0 ? 24 : direction < 0 ? -24 : 0 }
          }
          animate={{ opacity: 1, x: 0 }}
          exit={
            reducedMotion
              ? { opacity: 1, x: 0 }
              : { opacity: 0, x: direction > 0 ? -12 : direction < 0 ? 12 : 0 }
          }
          transition={reducedMotion ? { duration: 0 } : { duration: dur.small, ease }}
          className="w-full"
        >
          {screen}
        </motion.div>
      </AnimatePresence>
    </LayoutGroup>
  );
}

function AppInner() {
  const {
    user,
    isAuthenticated,
    isLoading: authIsLoading,
    isMockMode,
    authPersistenceMode,
    hasSealedRefreshToken,
    isRecoveringSession,
    isOfflineSession,
    refreshAccessToken,
    login,
    loginAsMock,
    logout,
    setAuthErrorToast,
    showSessionExpiredModal,
    setShowSessionExpiredModal,
    authErrorToast,
  } = useAuth();
  const {
    projects,
    activeProject,
    isLoading,
    isProjectsLoaded,
    storageAdapter,
    selectProject,
    createNewProject,
    renameProject,
    deleteProjectById,
    loadProjects,
  } = useApp();

  const hasSealedRefreshTokenRef = useRef(hasSealedRefreshToken);
  hasSealedRefreshTokenRef.current = hasSealedRefreshToken;
  const isOfflineSessionRef = useRef(isOfflineSession);
  isOfflineSessionRef.current = isOfflineSession;

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('expense_theme');
    return (saved === 'light' || saved === 'dark') ? saved : 'dark';
  });

  useEffect(() => {
    const root = window.document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.add('light');
      root.classList.remove('dark');
    }
    const scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) scheme.setAttribute('content', theme);
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute('content', theme === 'light' ? '#FAFAF9' : '#0B0C0F');
    localStorage.setItem('expense_theme', theme);
  }, [theme]);

  // Sync auth errors to Sonner toast
  useEffect(() => {
    if (authErrorToast) {
      showToast(authErrorToast, 'error');
    }
  }, [authErrorToast]);

  // State
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [locks, setLocks] = useState<MonthlyLock[]>([]);

  // Modals
  const [showTxnModal, setShowTxnModal] = useState(false);
  const [editingTxnId, setEditingTxnId] = useState<string | null>(null);
  const [editingTxnData, setEditingTxnData] = useState<Partial<Transaction>>({});
  
  const [showCategoryManagerModal, setShowCategoryManagerModal] = useState(false);
  const [showDuplicateWarningModal, setShowDuplicateWarningModal] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);

  // Global ⌘K / Ctrl+K keyboard shortcut (only when an active workspace exists)
  useEffect(() => {
    if (!isAuthenticated || !activeProject) {
      setShowCommandPalette(false);
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowCommandPalette(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated, activeProject]);

  const hasTriggeredOnboarding = useRef(false);
  useEffect(() => {
    if (!isAuthenticated) {
      hasTriggeredOnboarding.current = false;
      return;
    }
    if (isOfflineSession) return;
    if (isProjectsLoaded && !isLoading) {
      if (projects.length === 0 && !hasTriggeredOnboarding.current) {
        hasTriggeredOnboarding.current = true;
        setShowCreateModal(true);
      }
    }
  }, [isAuthenticated, isOfflineSession, isProjectsLoaded, projects.length, isLoading]);
  const [pendingDuplicateTxn, setPendingDuplicateTxn] = useState<Transaction | null>(null);
  
  const [showBulkDeleteConfirmModal, setShowBulkDeleteConfirmModal] = useState(false);
  const [selectedTxnIds, setSelectedTxnIds] = useState<Set<string>>(new Set());

  // Clear selections on project switch
  useEffect(() => {
    setSelectedTxnIds(new Set());
  }, [activeProject?.id]);

  const [categories, setCategories] = useState<Category[]>([]);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [ingestState, setIngestState] = useState<IngestState | null>(null);
  const refreshSeqRef = useRef(0);
  const hiddenSinceRef = useRef<number | null>(null);

  // Reset shadow categories & sync metadata immediately on workspace switch
  useEffect(() => {
    setCategories([]);
    setIngestState(null);
  }, [activeProject?.id]);

  // Hooks
  const txnHooks = useTransactions(storageAdapter, activeProject, locks, showToast, categories);
  const isCurrentMonthLocked = locks.some(lk => lk.month === txnHooks.selectedMonth && lk.locked);
  const budgetHooks = useBudgets(
    storageAdapter,
    activeProject,
    txnHooks.monthTransactions,
    txnHooks.transactions,
    txnHooks.selectedMonth,
    showToast,
    setAuthErrorToast,
    isCurrentMonthLocked
  );

  useEffect(() => {
    setCategories(budgetHooks.categories || []);
  }, [budgetHooks.categories]);

  const refreshProjectData = async (options?: { forceRemote?: boolean; silent?: boolean }) => {
    if (!isAuthenticated || !activeProject || !storageAdapter) return;
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    if (!isMockMode && options?.forceRemote && isOffline) {
      // Never wipe the in-memory adapter cache or force a remote reload while offline.
      if (!options.silent) {
        showToast('You are currently offline', 'error');
      }
      return;
    }
    const seq = ++refreshSeqRef.current;
    const projectId = activeProject.id;
    if (options?.forceRemote && !isOffline) {
      storageAdapter.invalidateCache?.(projectId);
    }
    setIsRefreshing(true);
    try {
      const throwOnError = Boolean(options?.forceRemote);
      const ingestPromise =
        typeof storageAdapter.getIngestState === 'function'
          ? storageAdapter.getIngestState(projectId).catch(() => undefined)
          : Promise.resolve(null);
      const locksPromise = storageAdapter.getLocks(projectId).catch(err => {
        console.error(err);
        if (throwOnError) throw err;
        return null;
      });
      const [, , fetchedLocks, fetchedIngest] = await Promise.all([
        txnHooks.refreshTransactions({ throwOnError }),
        budgetHooks.refreshBudgetsAndCategories({ throwOnError }),
        locksPromise,
        ingestPromise,
      ]);
      if (refreshSeqRef.current !== seq) return;
      if (fetchedLocks) setLocks(fetchedLocks);
      if (fetchedIngest !== undefined) {
        setIngestState(fetchedIngest);
      }
      if (options?.forceRemote && !options?.silent) {
        showToast('Workspace synced');
      }
    } catch (err: unknown) {
      if (refreshSeqRef.current !== seq) return;
      if (options?.forceRemote && !options?.silent) {
        showToast(err instanceof Error ? err.message : 'Failed to refresh workspace', 'error');
      }
    } finally {
      if (refreshSeqRef.current === seq) {
        setIsRefreshing(false);
      }
    }
  };

  const lastSyncAt = useMemo(
    () => resolveLatestSyncAt(ingestState, txnHooks.transactions),
    [ingestState, txnHooks.transactions]
  );

  const isSyncStale = !isMockMode && isSyncTimestampStale(lastSyncAt);

  // Auto-refresh from Google Sheets when returning to a tab hidden for >60s
  useEffect(() => {
    if (!isAuthenticated || !activeProject || isMockMode) return;
    let cancelled = false;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenSinceRef.current = Date.now();
      } else if (document.visibilityState === 'visible') {
        const hiddenAt = hiddenSinceRef.current;
        hiddenSinceRef.current = null;
        if (!hiddenAt || Date.now() - hiddenAt <= 60_000) return;
        if (typeof navigator !== 'undefined' && !navigator.onLine) return;

        void (async () => {
          if (
            !isMockMode &&
            hasSealedRefreshTokenRef.current &&
            (isOfflineSessionRef.current || isStoredGoogleTokenMissingOrExpiringSoon())
          ) {
            const refreshedToken = await refreshAccessToken({ reason: 'visibility_sync' });
            if (cancelled || !refreshedToken) return;
          }
          if (cancelled || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
          await refreshProjectData({ forceRemote: true, silent: true });
        })();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, activeProject?.id, isMockMode, storageAdapter, refreshAccessToken]);

  const csvHooks = useCsvImport(
    txnHooks.transactions,
    locks,
    budgetHooks.categories,
    activeProject,
    storageAdapter,
    refreshProjectData,
    showToast,
    txnHooks.setSelectedMonth
  );

  useEffect(() => {
    refreshProjectData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, activeProject, storageAdapter]);

  useEffect(() => {
    if (isCurrentMonthLocked) {
      setSelectedTxnIds(new Set());
    }
  }, [isCurrentMonthLocked]);

  const toggleSelectTxn = (id: string) => {
    setSelectedTxnIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const rangeSelectTxns = (ids: string[], select: boolean) => {
    setSelectedTxnIds(prev => {
      const next = new Set(prev);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const handleOpenAddTxn = (defaultType?: 'income' | 'expense' | 'transfer') => {
    if (isCurrentMonthLocked) {
      showToast(`Month ${txnHooks.selectedMonth} is locked.`);
      return;
    }
    setEditingTxnId(null);
    const currLocalMonth = getCurrentLocalMonth();
    const defaultDate =
      txnHooks.selectedMonth === 'all' || txnHooks.selectedMonth === currLocalMonth
        ? getLocalTodayDate()
        : `${txnHooks.selectedMonth}-01`;
    setEditingTxnData(
      defaultType === 'income'
        ? { date: defaultDate, type: 'income', category: 'income' }
        : defaultType === 'transfer'
        ? { date: defaultDate, type: 'transfer', category: 'transfers' }
        : { date: defaultDate }
    );
    setShowTxnModal(true);
  };

  // Global 'n' / 'N' keyboard shortcut to open Add Transaction modal
  useEffect(() => {
    const handleNShortcut = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        e.key.toLowerCase() === 'n' &&
        isAuthenticated &&
        activeProject &&
        !showTxnModal &&
        !isCurrentMonthLocked
      ) {
        e.preventDefault();
        handleOpenAddTxn();
      }
    };
    window.addEventListener('keydown', handleNShortcut);
    return () => window.removeEventListener('keydown', handleNShortcut);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, activeProject, showTxnModal, txnHooks.selectedMonth, isCurrentMonthLocked]);

  const handleEditTxn = (txn: Transaction) => {
    setEditingTxnId(txn.id);
    setEditingTxnData(txn);
    setShowTxnModal(true);
  };

  // Clear selections on month switch or route hash change
  useEffect(() => {
    setSelectedTxnIds(new Set());
  }, [txnHooks.selectedMonth]);

  useEffect(() => {
    const handleHashReset = () => setSelectedTxnIds(new Set());
    window.addEventListener('hashchange', handleHashReset);
    return () => window.removeEventListener('hashchange', handleHashReset);
  }, []);

  const toggleSelectAllTxns = (visibleIds: string[]) => {
    if (visibleIds.length > 0 && visibleIds.every(id => selectedTxnIds.has(id))) {
      setSelectedTxnIds(new Set());
    } else {
      setSelectedTxnIds(new Set(visibleIds));
    }
  };

  const clearSelectedTxns = () => {
    setSelectedTxnIds(new Set());
  };

  const lockActionCooldownRef = useRef<number>(0);

  const handleLockCurrentMonth = async () => {
    if (!activeProject || !storageAdapter) return;
    if (!txnHooks.selectedMonth || txnHooks.selectedMonth === 'all') {
      showToast('Select a specific month before locking.', 'error');
      return;
    }
    const now = Date.now();
    if (now - lockActionCooldownRef.current < 300) return;
    lockActionCooldownRef.current = now;
    try {
      const pendingInMonth = txnHooks.monthTransactions.filter(t => isTransactionPending(t)).length;
      const reviewInMonth = txnHooks.monthTransactions.filter(t =>
        isTransactionNeedsReview(t, txnHooks.duplicateTxnIds)
      ).length;
      if (typeof storageAdapter.saveBudgetSnapshot === 'function') {
        const canonicalBudgets = cleanBudgetsForSave(
          budgetHooks.budgets,
          budgetHooks.categories
        );
        await storageAdapter.saveBudgetSnapshot(
          activeProject.id,
          txnHooks.selectedMonth,
          canonicalBudgets
        );
      }
      await storageAdapter.saveLock(activeProject.id, { month: txnHooks.selectedMonth, locked: true, lockedAt: new Date().toISOString() });
      setSelectedTxnIds(new Set());
      const cautions: string[] = [];
      if (pendingInMonth > 0) cautions.push(`${pendingInMonth} pending`);
      if (reviewInMonth > 0) cautions.push(`${reviewInMonth} needs review`);
      showToast(
        cautions.length > 0
          ? `Month ${txnHooks.selectedMonth} locked (note: ${cautions.join(', ')} remaining).`
          : `Month ${txnHooks.selectedMonth} locked.`
      );
      refreshProjectData();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to lock month', 'error');
    }
  };

  const handleUnlockCurrentMonth = async () => {
    if (!activeProject || !storageAdapter) return;
    if (!txnHooks.selectedMonth || txnHooks.selectedMonth === 'all') return;
    const now = Date.now();
    if (now - lockActionCooldownRef.current < 300) return;
    lockActionCooldownRef.current = now;
    try {
      await storageAdapter.saveLock(activeProject.id, { month: txnHooks.selectedMonth, locked: false });
      showToast(`Month ${txnHooks.selectedMonth} unlocked.`);
      refreshProjectData();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to unlock month', 'error');
    }
  };

  const handleLoadSampleData = async () => {
    if (!activeProject || !storageAdapter) return;
    try {
      const sample = await generateSampleData();
      if (txnHooks.transactions.length > 0) {
        await clearWorkspaceData(storageAdapter, activeProject.id);
      }
      await storageAdapter.saveTransactions(activeProject.id, sample.transactions, {
        ignoreLocks: true,
      });
      await storageAdapter.saveBudgets(activeProject.id, sample.budgets);
      setSelectedTxnIds(new Set());
      await refreshProjectData();
      showToast('Sample data loaded for the past 4 months!');
    } catch (e: unknown) {
      showToast(`Failed to load sample data: ${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const handleQuickExportJson = async () => {
    if (!activeProject || !storageAdapter) return;
    try {
      const snapshot = await buildWorkspaceSnapshot({
        project: activeProject,
        storageAdapter,
      });
      const filename = downloadWorkspaceSnapshotJson(snapshot);
      showToast(`Exported ${filename}`);
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to export JSON backup', 'error');
    }
  };

  const handleQuickExportCsv = () => {
    if (!activeProject || txnHooks.transactions.length === 0) {
      showToast('No transactions to export', 'error');
      return;
    }
    const sorted = [...txnHooks.transactions].sort(
      (a, b) => (a.date || '').localeCompare(b.date || '') || (a.id || '').localeCompare(b.id || '')
    );
    const csvContent = buildTransactionsCsvExport(sorted, budgetHooks.categories);
    const filename = `nidhi-transactions-${slugifyWorkspaceName(activeProject.name)}-${getLocalTodayDate()}.csv`;
    triggerFileDownload(csvContent, filename, 'text/csv;charset=utf-8;');
    showToast(`Exported ${sorted.length} transactions to CSV`);
  };

  const totalReviewCount = useMemo(
    () => txnHooks.transactions.filter(t => isTransactionNeedsReview(t, txnHooks.duplicateTxnIds)).length,
    [txnHooks.transactions, txnHooks.duplicateTxnIds]
  );

  const mainRef = useRef<HTMLElement>(null);

  return (
    <NavigationProvider
      activeMonth={txnHooks.selectedMonth}
      onMonthChange={txnHooks.setSelectedMonth}
      onSelectProject={selectProject}
      categories={budgetHooks.categories}
      monthTransactions={txnHooks.monthTransactions}
      categoryTxnCount={txnHooks.filteredTransactions.length}
      monthTxnCount={txnHooks.monthTransactions.length}
      mainRef={mainRef}
    >
      <AppLayout>
      <Navbar
        user={user}
        isMockMode={isMockMode}
        activeProject={activeProject}
        theme={theme}
        toggleTheme={() => setTheme(prev => prev === 'dark' ? 'light' : 'dark')}
        onOpenCommandPalette={isAuthenticated && activeProject ? () => setShowCommandPalette(true) : undefined}
      />

      <div className="flex-1 flex print:block overflow-hidden print:overflow-visible min-h-0">
        {isAuthenticated && (
          <Sidebar
            activeProject={activeProject}
            projects={projects}
            onSelectProject={pId => selectProject(pId)}
            onOpenCreateProject={() => setShowCreateModal(true)}
            user={user}
            isMockMode={isMockMode}
            theme={theme}
            toggleTheme={() => setTheme(prev => prev === 'dark' ? 'light' : 'dark')}
            onOpenCommandPalette={activeProject ? () => setShowCommandPalette(true) : undefined}
            logout={logout}
            onOpenAddTxn={() => handleOpenAddTxn()}
            isLockedMonth={isCurrentMonthLocked}
            totalReviewCount={totalReviewCount}
          />
        )}

        <main ref={mainRef} className="flex-1 overflow-y-auto print:overflow-visible px-4 md:px-6 print:px-0 pt-0 pb-24 md:pb-4 print:pb-0 w-full relative custom-scrollbar">
          <div className="max-w-6xl mx-auto w-full">
            {!authIsLoading && !isRecoveringSession && isAuthenticated && !isMockMode && isOfflineSession && (
              <div
                data-testid="offline-session-banner"
                role="status"
                aria-live="polite"
                className="print:hidden mt-2 mb-1 px-3.5 py-2 rounded-[10px] bg-warning/10 border border-warning/30 text-warning text-label font-medium flex items-center gap-2"
              >
                <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Offline — will reconnect automatically when back online</span>
              </div>
            )}
            {authIsLoading || isRecoveringSession ? (
              <div
                data-testid="auth-recovering-screen"
                role="status"
                aria-live="polite"
                className="relative flex flex-col items-center justify-center min-h-[68vh] py-12 px-4 text-center overflow-hidden"
              >
                <div className="mb-6">
                  <LotusEmblem size="lg" />
                </div>
                <div className="inline-flex items-center gap-2.5 px-4 py-2 rounded-full bg-card/85 border border-[hsl(var(--gold)/0.32)] shadow-[0_8px_28px_-10px_hsl(var(--gold-bright)/0.25)]">
                  <Loader2 className="w-4 h-4 animate-spin text-[hsl(var(--gold-bright))]" aria-hidden="true" />
                  <span className="text-body font-medium text-foreground tracking-tight">
                    Restoring your session…
                  </span>
                </div>
                <p className="mt-3 text-label text-muted-foreground">
                  Connecting securely to your Google Workspace
                </p>
              </div>
            ) : !isAuthenticated ? (
          <motion.div
            variants={vaultContainer}
            initial="hidden"
            animate="show"
            className="relative flex flex-col items-center justify-center min-h-[68vh] py-12 px-4 text-center overflow-hidden"
          >
            <motion.div variants={vaultItem} className="mb-7">
              <LotusEmblem size="lg" />
            </motion.div>

            <motion.h2
              variants={vaultItem}
              className="text-4xl sm:text-5xl font-bold mb-3 tracking-tight text-foreground"
            >
              Nidhi<span className="text-[hsl(var(--gold-bright))]">.</span>
            </motion.h2>

            <motion.p
              variants={vaultItem}
              className="text-base sm:text-lg text-muted-foreground mb-9 max-w-md leading-relaxed"
            >
              Calm personal finance, in your own Sheet. Serverless budgeting &amp; wealth clarity connected directly to your Google Workspace.
            </motion.p>

            <motion.div
              variants={vaultItem}
              className="flex flex-wrap items-center justify-center gap-3.5"
            >
              <motion.button
                type="button"
                onClick={login}
                data-testid="google-login-btn"
                whileTap={{ scale: 0.98 }}
                className="nidhi-shimmer px-7 py-3.5 bg-primary hover:bg-primary/95 text-primary-foreground rounded-xl font-semibold border border-[hsl(var(--gold)/0.45)] shadow-[0_8px_28px_-8px_hsl(var(--gold-bright)/0.32)] transition-colors focus-visible:ring-2 ring-[hsl(var(--gold)/0.6)]"
              >
                Sign In with Google
              </motion.button>
              <motion.button
                type="button"
                onClick={loginAsMock}
                data-testid="mock-login-btn"
                whileTap={{ scale: 0.98 }}
                className="px-7 py-3.5 bg-card/70 hover:bg-surface2 border border-border hover:border-[hsl(var(--gold)/0.38)] text-foreground rounded-xl font-semibold transition-colors focus-visible:ring-2 ring-[hsl(var(--gold)/0.5)]"
              >
                Try Demo Mode
              </motion.button>
            </motion.div>
          </motion.div>
        ) : activeProject ? (
          <MainRouter
            activeProject={activeProject}
            projects={projects}
            storageAdapter={storageAdapter}
            selectProject={selectProject}
            renameProject={renameProject}
            deleteProjectById={deleteProjectById}
            refreshProjectData={refreshProjectData}
            isRefreshing={isRefreshing}
            lastSyncAt={lastSyncAt}
            isSyncStale={isSyncStale}
            setShowCreateModal={setShowCreateModal}
            txnHooks={txnHooks}
            budgetHooks={budgetHooks}
            csvHooks={csvHooks}
            isCurrentMonthLocked={isCurrentMonthLocked}
            locks={locks}
            selectedTxnIds={selectedTxnIds}
            setSelectedTxnIds={setSelectedTxnIds}
            toggleSelectTxn={toggleSelectTxn}
            rangeSelectTxns={rangeSelectTxns}
            toggleSelectAllTxns={toggleSelectAllTxns}
            clearSelectedTxns={clearSelectedTxns}
            handleOpenAddTxn={handleOpenAddTxn}
            handleEditTxn={handleEditTxn}
            handleLockCurrentMonth={handleLockCurrentMonth}
            handleUnlockCurrentMonth={handleUnlockCurrentMonth}
            setShowCategoryManagerModal={setShowCategoryManagerModal}
            setShowBulkDeleteConfirmModal={setShowBulkDeleteConfirmModal}
            setShowShareModal={setShowShareModal}
            theme={theme}
            setTheme={setTheme}
            isMockMode={isMockMode}
            authPersistenceMode={authPersistenceMode}
            hasSealedRefreshToken={hasSealedRefreshToken}
            isOfflineSession={isOfflineSession}
            user={user}
            logout={logout}
            onLoadSampleData={isMockMode ? handleLoadSampleData : undefined}
          />
        ) : !isProjectsLoaded || isLoading ? (
          <div className="flex items-center justify-center h-[60vh]">
            <Loader2 className="w-8 h-8 animate-spin text-primary" />
          </div>
        ) : (
          <div data-testid="no-projects-prompt" className="flex flex-col items-center justify-center h-[60vh] text-center gap-4">
            <h2 className="text-2xl font-bold tracking-tight text-foreground">Create Your Workspace</h2>
            <p className="text-muted-foreground max-w-md">Create a workspace to start tracking expenses, monthly budgets, and financial statements.</p>
            {!showCreateModal && (
              <button
                type="button"
                data-testid="create-project-btn"
                onClick={() => setShowCreateModal(true)}
                className="px-6 py-3 bg-primary hover:bg-primary/90 text-primary-foreground rounded-xl font-semibold transition-colors"
              >
                Create Workspace
              </button>
            )}
          </div>
        )}
          </div>
        </main>
      </div>

      {isAuthenticated && activeProject && (
        <BottomNav
          onOpenAddTxn={() => handleOpenAddTxn()}
          isLockedMonth={isCurrentMonthLocked}
          totalReviewCount={totalReviewCount}
        />
      )}

      {isAuthenticated && activeProject && (
        <CommandPalette
          isOpen={showCommandPalette}
          onClose={() => setShowCommandPalette(false)}
          categories={budgetHooks.categories}
          transactions={txnHooks.transactions}
          onOpenAddTxn={() => handleOpenAddTxn()}
          onOpenCsvImport={() => {
            csvHooks.setCsvStep(1);
            csvHooks.setShowCsvWizard(true);
          }}
          onToggleTheme={() => setTheme(prev => prev === 'dark' ? 'light' : 'dark')}
          onToggleLockMonth={isCurrentMonthLocked ? handleUnlockCurrentMonth : handleLockCurrentMonth}
          isMonthLocked={isCurrentMonthLocked}
          onOpenCategoryManager={() => setShowCategoryManagerModal(true)}
          onOpenCreateProject={() => setShowCreateModal(true)}
          onExportWorkspaceJson={handleQuickExportJson}
          onExportFullCsv={handleQuickExportCsv}
        />
      )}

      <ModalHost
        showTxnModal={showTxnModal}
        setShowTxnModal={setShowTxnModal}
        editingTxnId={editingTxnId}
        editingTxnData={editingTxnData}
        pendingDuplicateTxn={pendingDuplicateTxn}
        setPendingDuplicateTxn={setPendingDuplicateTxn}
        showDuplicateWarningModal={showDuplicateWarningModal}
        setShowDuplicateWarningModal={setShowDuplicateWarningModal}
        showCategoryManagerModal={showCategoryManagerModal}
        setShowCategoryManagerModal={setShowCategoryManagerModal}
        showCreateModal={showCreateModal}
        setShowCreateModal={setShowCreateModal}
        showShareModal={showShareModal}
        setShowShareModal={setShowShareModal}
        showBulkDeleteConfirmModal={showBulkDeleteConfirmModal}
        setShowBulkDeleteConfirmModal={setShowBulkDeleteConfirmModal}
        showSessionExpiredModal={showSessionExpiredModal}
        setShowSessionExpiredModal={setShowSessionExpiredModal}
        selectedTxnIds={selectedTxnIds}
        setSelectedTxnIds={setSelectedTxnIds}
        activeProject={activeProject}
        createNewProject={createNewProject}
        loadProjects={loadProjects}
        refreshProjectData={refreshProjectData}
        storageAdapter={storageAdapter}
        login={login}
        logout={logout}
        locks={locks}
        txnHooks={txnHooks}
        budgetHooks={budgetHooks}
        csvHooks={csvHooks}
      />
    </AppLayout>
    </NavigationProvider>
  );
}

function App() {
  return (
    <AuthProvider>
      <AppProvider>
        <MotionConfig reducedMotion="user" transition={{ duration: dur.small, ease }}>
          <AppInner />
        </MotionConfig>
      </AppProvider>
    </AuthProvider>
  );
}

export default App;
