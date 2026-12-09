import React, { useState } from 'react';
import { Transaction, Project, StorageAdapter, MonthlyLock } from '../../services/storage';
import type { LoginOptions } from '../../context/AuthContext';
import { useTransactions } from '../../hooks/useTransactions';
import { useBudgets } from '../../hooks/useBudgets';
import { useCsvImport } from '../../hooks/useCsvImport';
import { showToast } from '../../utils/toast';
import { Modal } from '../common/Modal';
import { TransactionModal } from './TransactionModal';
import { CategoryManagerModal } from './CategoryManagerModal';
import { CsvImportWizard } from './CsvImportWizard';
import { DuplicateWarningModal, CsvDuplicateWarningModal } from './DuplicateWarningModals';
import { CreateProjectModal } from './CreateProjectModal';
import { ShareProjectModal } from './ShareProjectModal';

export interface ModalHostProps {
  showTxnModal: boolean;
  setShowTxnModal: (v: boolean) => void;
  editingTxnId: string | null;
  editingTxnData?: Partial<Transaction>;
  pendingDuplicateTxn: Transaction | null;
  setPendingDuplicateTxn: (t: Transaction | null) => void;
  showDuplicateWarningModal: boolean;
  setShowDuplicateWarningModal: (v: boolean) => void;
  showCategoryManagerModal: boolean;
  setShowCategoryManagerModal: (v: boolean) => void;
  showCreateModal: boolean;
  setShowCreateModal: (v: boolean) => void;
  showShareModal: boolean;
  setShowShareModal: (v: boolean) => void;
  showBulkDeleteConfirmModal: boolean;
  setShowBulkDeleteConfirmModal: (v: boolean) => void;
  showSessionExpiredModal: boolean;
  setShowSessionExpiredModal: (v: boolean) => void;
  selectedTxnIds: Set<string>;
  setSelectedTxnIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  activeProject: Project | null;
  createNewProject: (name: string) => Promise<unknown>;
  loadProjects: () => Promise<void>;
  refreshProjectData: () => void;
  storageAdapter: StorageAdapter | null;
  login: (options?: LoginOptions) => Promise<void> | void;
  logout: () => Promise<void> | void;
  locks?: MonthlyLock[];
  txnHooks: ReturnType<typeof useTransactions>;
  budgetHooks: ReturnType<typeof useBudgets>;
  csvHooks: ReturnType<typeof useCsvImport>;
}

export const ModalHost: React.FC<ModalHostProps> = ({
  showTxnModal,
  setShowTxnModal,
  editingTxnId,
  editingTxnData,
  pendingDuplicateTxn,
  setPendingDuplicateTxn,
  showDuplicateWarningModal,
  setShowDuplicateWarningModal,
  showCategoryManagerModal,
  setShowCategoryManagerModal,
  showCreateModal,
  setShowCreateModal,
  showShareModal,
  setShowShareModal,
  showBulkDeleteConfirmModal,
  setShowBulkDeleteConfirmModal,
  showSessionExpiredModal,
  setShowSessionExpiredModal,
  selectedTxnIds,
  setSelectedTxnIds,
  activeProject,
  createNewProject,
  loadProjects,
  refreshProjectData,
  storageAdapter,
  login,
  logout,
  locks,
  txnHooks,
  budgetHooks,
  csvHooks,
}) => {
  const [isReconnecting, setIsReconnecting] = useState(false);
  const isEditingTxnLocked = Boolean(
    editingTxnId &&
      editingTxnData?.date &&
      locks?.some(lk => lk.locked && editingTxnData.date!.startsWith(lk.month))
  );

  return (
    <>
      {showTxnModal && (
        <TransactionModal
          showTxnModal={showTxnModal}
          setShowTxnModal={setShowTxnModal}
          categories={budgetHooks.categories}
          editingTxnId={editingTxnId}
          initialData={editingTxnData}
          transactions={txnHooks.transactions}
          availableTags={txnHooks.availableTags}
          duplicateTxnIds={txnHooks.duplicateTxnIds}
          executeSaveTransaction={txnHooks.executeSaveTransaction}
          setPendingDuplicateTxn={setPendingDuplicateTxn}
          setShowDuplicateWarningModal={setShowDuplicateWarningModal}
          setShowCategoryManagerModal={setShowCategoryManagerModal}
          locks={locks}
          isTxnLocked={isEditingTxnLocked}
          onDismissReview={txnHooks.handleDismissReview}
          onApplyMerchantSweep={txnHooks.handleApplyMerchantSweep}
          onDeleteTransaction={id => {
            txnHooks.handleDeleteTxn(id, () => {
              setSelectedTxnIds(prev => {
                const next = new Set(prev);
                next.delete(id);
                return next;
              });
              setShowTxnModal(false);
            });
          }}
        />
      )}

      {showCategoryManagerModal && (
        <CategoryManagerModal
          showModal={showCategoryManagerModal}
          setShowModal={setShowCategoryManagerModal}
          categories={budgetHooks.categories}
          transactions={txnHooks.transactions}
          locks={locks}
          handleSaveCategory={budgetHooks.handleSaveCategory}
          handleDeleteCategory={budgetHooks.handleDeleteCategory}
          handleExecuteBulkCategoryUpdate={txnHooks.handleExecuteBulkCategoryUpdate}
        />
      )}

      {showCreateModal && (
        <CreateProjectModal
          showModal={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onCreate={async name => {
            await createNewProject(name);
            showToast('Project created successfully');
          }}
        />
      )}

      {showShareModal && activeProject && (
        <ShareProjectModal
          showModal={showShareModal}
          onClose={() => setShowShareModal(false)}
          collaborators={activeProject.collaborators || []}
          onAddCollaborator={async email => {
            if (!storageAdapter || !activeProject) return;
            try {
              await storageAdapter.shareProject(activeProject.id, email);
              showToast('Collaborator added');
              await loadProjects();
              refreshProjectData();
            } catch (err: unknown) {
              showToast(
                err instanceof Error ? err.message : 'Failed to share project',
                'error'
              );
            }
          }}
        />
      )}

      {csvHooks.showCsvWizard && (
        <CsvImportWizard
          {...csvHooks}
          categories={budgetHooks.categories}
          setShowCategoryManagerModal={setShowCategoryManagerModal}
        />
      )}

      {showDuplicateWarningModal && (
        <DuplicateWarningModal
          showModal={showDuplicateWarningModal}
          pendingTxn={pendingDuplicateTxn}
          isEdit={!!editingTxnId}
          onCancel={() => setShowDuplicateWarningModal(false)}
          onProceed={async () => {
            if (pendingDuplicateTxn) {
              const verifiedLabels = Array.from(
                new Set([
                  ...(Array.isArray(pendingDuplicateTxn.labels)
                    ? pendingDuplicateTxn.labels
                    : []),
                  'duplicate-verified',
                ])
              );
              const verifiedTxn: Transaction = {
                ...pendingDuplicateTxn,
                labels: verifiedLabels,
              };
              const ok = await txnHooks.executeSaveTransaction(
                verifiedTxn,
                !!editingTxnId
              );
              if (ok) {
                setShowTxnModal(false);
              }
              setShowDuplicateWarningModal(false);
            }
          }}
        />
      )}

      {csvHooks.showCsvDuplicateWarningModal && (
        <CsvDuplicateWarningModal
          showModal={csvHooks.showCsvDuplicateWarningModal}
          isImporting={csvHooks.isImportingCsv}
          onCancel={() => csvHooks.setShowCsvDuplicateWarningModal(false)}
          onProceed={csvHooks.executeCommitCsvImport}
        />
      )}

      <Modal
        isOpen={showBulkDeleteConfirmModal}
        onClose={() => setShowBulkDeleteConfirmModal(false)}
        title={`Delete ${selectedTxnIds.size} records?`}
        maxWidth="max-w-sm"
        overlayClassName="z-[60]"
        className="p-6 text-center border border-destructive/30"
      >
        <h2 className="text-xl font-bold text-destructive mb-2">
          Delete {selectedTxnIds.size} records?
        </h2>
        <p className="text-muted-foreground mb-6 text-sm">
          This action cannot be undone.
        </p>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={() => setShowBulkDeleteConfirmModal(false)}
            className="flex-1 px-4 py-2 bg-card border border-border rounded-xl font-bold"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              txnHooks.handleExecuteBulkDelete(selectedTxnIds, () => {
                setSelectedTxnIds(new Set());
                setShowBulkDeleteConfirmModal(false);
              });
            }}
            className="flex-1 px-4 py-2 bg-destructive text-destructive-foreground rounded-xl font-semibold hover:opacity-90 transition-opacity"
          >
            Delete
          </button>
        </div>
      </Modal>

      <Modal
        isOpen={showSessionExpiredModal}
        onClose={() => {
          setShowSessionExpiredModal(false);
        }}
        dataTestId="session-expired-modal"
        title="Reconnect Google Session"
        maxWidth="max-w-sm"
        className="p-6 text-center"
      >
        <h3 className="font-bold text-base text-foreground mb-2">
          Google Session Expired
        </h3>
        <p className="text-xs text-muted-foreground mb-5 leading-relaxed">
          Your Google authorization needs to be reconnected to keep syncing your workspace. Reconnect in one tap without losing your current workspace, or sign out to switch accounts.
        </p>
        <div className="flex flex-col gap-2.5">
          <button
            type="button"
            data-testid="modal-reconnect-btn"
            disabled={isReconnecting}
            onClick={() => {
              if (isReconnecting) return;
              setIsReconnecting(true);
              void Promise.resolve(login({ forceAccountSelect: false })).finally(() => {
                setIsReconnecting(false);
                setShowSessionExpiredModal(false);
              });
            }}
            className="w-full px-4 py-2.5 rounded-[10px] bg-primary hover:bg-primary/95 text-primary-foreground text-xs font-semibold border border-[hsl(var(--gold)/0.4)] transition-colors focus-visible:ring-2 ring-ring/40 disabled:opacity-60"
          >
            Reconnect Google
          </button>
          <button
            type="button"
            data-testid="modal-ok-btn"
            onClick={() => {
              setShowSessionExpiredModal(false);
              void logout();
            }}
            className="w-full px-4 py-2 rounded-[10px] bg-surface2 hover:bg-secondary border border-border text-muted-foreground hover:text-foreground text-xs font-medium transition-colors focus-visible:ring-2 ring-ring/40"
          >
            Sign Out / Switch Account
          </button>
        </div>
      </Modal>
    </>
  );
};
