import React, { useState, useMemo } from 'react';
import { ArrowRight, ChevronRight, Search, Plus, Edit2, Trash2 } from 'lucide-react';
import {
  DEFAULT_CATEGORIES,
  type Transaction,
  type Category,
  type Budget,
  type SpendingBucket,
  type MonthlyLock,
} from '../../services/storage';
import { useNavigation } from '../../hooks/useNavigation';
import { formatMoney, splitMoneyParts } from '../../utils/formatters';
import { bucketOf } from '../../utils/categorizer';
import {
  deriveCategoryBucket,
  isRefundTransaction,
  doesTransactionMatchCategory,
  getCategoryAliasOptions,
  mergeCategoriesWithDefaults,
  resolveCanonicalParent,
  resolveCategoryById,
  resolveEffectiveCategoryBudget,
} from '../../utils/metrics';
import { toBucketRouteSlug } from '../../utils/navigation';
import { normalizeMerchantPayee } from '../../utils/trendsAnalytics';
import { DailySpendTimeline } from './DailySpendTimeline';
import { BUCKETS, bucketColor, negativeColor } from '../../theme/buckets';
import { RollingNumber } from '../motion/RollingNumber';
import {
  resolveTransactionAccount,
  formatAccountDisplay,
  getVisibleUserTags,
  isTransactionMonthLocked,
} from '../../utils/transactionTaxonomy';

export interface Level3CategoryViewProps {
  categoryId: string;
  month: string;
  transactions: Transaction[];
  categories: Category[];
  budgets: Budget[];
  locks?: MonthlyLock[];
  activeMonthsCount?: number;
  onOpenAddTxn: () => void;
  onEditTxn?: (txn: Transaction) => void;
  onDeleteTxn?: (id: string) => void;
  className?: string;
}

function formatDayGroupHeader(dateStr: string): string {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || 'Recent';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt
    .toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    })
    .toUpperCase();
}

export const Level3CategoryView: React.FC<Level3CategoryViewProps> = ({
  categoryId,
  month,
  transactions,
  categories,
  budgets,
  locks = [],
  activeMonthsCount = 1,
  onOpenAddTxn,
  onEditTxn,
  onDeleteTxn,
  className = '',
}) => {
  const { currentRoute, navigate } = useNavigation();
  const [searchTerm, setSearchTerm] = useState('');
  const isCategoryMonthLocked =
    month !== 'all' && isTransactionMonthLocked(`${month}-01`, locks);
  const periodMultiplier = month === 'all' ? Math.max(1, activeMonthsCount || 1) : 1;

  const effectiveCategories = useMemo(
    () => mergeCategoriesWithDefaults(categories, DEFAULT_CATEGORIES),
    [categories]
  );

  const parentCats = useMemo(
    () => effectiveCategories.filter(c => !c.parentId),
    [effectiveCategories]
  );
  const subCats = useMemo(
    () => effectiveCategories.filter(c => Boolean(c.parentId)),
    [effectiveCategories]
  );
  const aliasOpts = useMemo(
    () => getCategoryAliasOptions(effectiveCategories),
    [effectiveCategories]
  );

  const matchedCategory = useMemo(
    () => resolveCategoryById(categoryId, effectiveCategories, aliasOpts),
    [categoryId, effectiveCategories, aliasOpts]
  );

  const isKnownCategory = Boolean(matchedCategory);

  const baseCategory = useMemo(() => {
    if (matchedCategory) return matchedCategory;

    return {
      id: categoryId,
      name: categoryId.charAt(0).toUpperCase() + categoryId.slice(1),
      emoji: '🏷️',
      color: bucketColor('fixed'),
    };
  }, [matchedCategory, categoryId]);

  const derivedBucketId: SpendingBucket = useMemo(
    () => deriveCategoryBucket(baseCategory.id || baseCategory.name, baseCategory),
    [baseCategory]
  );

  // Respect source bucket (?fromBucket=) when drilled in from Level2BucketView
  const { scopedBucket, bucketRouteSlug, bucketLabel, accentColor } = useMemo(() => {
    const normalizedFrom = toBucketRouteSlug(currentRoute.bucketId);
    if (normalizedFrom === 'fixed') {
      return {
        scopedBucket: 'fixed' as SpendingBucket,
        bucketRouteSlug: 'fixed',
        bucketLabel: BUCKETS.fixed.label,
        accentColor: bucketColor('fixed'),
      };
    }
    if (normalizedFrom === 'variable') {
      return {
        scopedBucket: 'flexible' as SpendingBucket,
        bucketRouteSlug: 'variable',
        bucketLabel: BUCKETS.flexible.label,
        accentColor: bucketColor('flexible'),
      };
    }
    if (normalizedFrom === 'non-monthly') {
      return {
        scopedBucket: 'non-monthly' as SpendingBucket,
        bucketRouteSlug: 'non-monthly',
        bucketLabel: BUCKETS['non-monthly'].label,
        accentColor: bucketColor('non-monthly'),
      };
    }
    if (normalizedFrom === 'income') {
      return {
        scopedBucket: null as SpendingBucket | null,
        bucketRouteSlug: 'income',
        bucketLabel: 'Income & saved',
        accentColor: bucketColor('saved'),
      };
    }
    return {
      scopedBucket: null as SpendingBucket | null,
      bucketRouteSlug: toBucketRouteSlug(derivedBucketId) || 'variable',
      bucketLabel: BUCKETS[derivedBucketId]?.label || 'Variable',
      accentColor: bucketColor(derivedBucketId),
    };
  }, [currentRoute.bucketId, derivedBucketId]);

  const isScopedToNonHomeBucket = Boolean(scopedBucket && scopedBucket !== derivedBucketId);

  const monthlyBudget = useMemo(() => {
    return resolveEffectiveCategoryBudget(baseCategory.id, budgets, effectiveCategories)
      .effectiveBudget;
  }, [budgets, baseCategory.id, effectiveCategories]);

  // Guardrail G5: Only apply the category's home-bucket budget when unscoped or viewing its home bucket
  const budget = isScopedToNonHomeBucket ? 0 : monthlyBudget * periodMultiplier;

  const allCategoryTransactions = useMemo(() => {
    return transactions.filter(t => {
      const matchMonth = month === 'all' || (t.date && t.date.startsWith(month));
      if (!matchMonth) return false;
      if (t.type !== 'expense' && !isRefundTransaction(t)) return false;

      return doesTransactionMatchCategory(t, baseCategory, effectiveCategories, {
        parentCats,
        subCats,
        aliasOpts,
      });
    });
  }, [transactions, month, baseCategory, effectiveCategories, parentCats, subCats, aliasOpts]);

  const categoryTransactions = useMemo(() => {
    if (!scopedBucket) return allCategoryTransactions;
    return allCategoryTransactions.filter(
      t => bucketOf(t, effectiveCategories) === scopedBucket
    );
  }, [allCategoryTransactions, scopedBucket, effectiveCategories]);

  const category = useMemo(() => {
    if (matchedCategory) return matchedCategory;
    const sampleTxn = categoryTransactions[0] ?? allCategoryTransactions[0];
    if (!sampleTxn) return baseCategory;
    const inferredName = resolveCanonicalParent(sampleTxn, effectiveCategories, {
      parentCats,
      subCats,
      aliasOpts,
    }).name;
    return inferredName ? { ...baseCategory, name: inferredName } : baseCategory;
  }, [
    matchedCategory,
    categoryTransactions,
    allCategoryTransactions,
    baseCategory,
    effectiveCategories,
    parentCats,
    subCats,
    aliasOpts,
  ]);

  const allCategoryTotalSpent = useMemo(() => {
    let rawNet = 0;
    for (const t of allCategoryTransactions) {
      const amt = Number(t.amount) || 0;
      rawNet += isRefundTransaction(t) ? -amt : amt;
    }
    return Math.max(0, rawNet);
  }, [allCategoryTransactions]);

  const hasOtherBucketTxns = Boolean(
    scopedBucket && allCategoryTransactions.length > categoryTransactions.length
  );

  const { totalSpent, categoryRefundTotal } = useMemo(() => {
    let rawNet = 0;
    let refunds = 0;
    for (const t of categoryTransactions) {
      const amt = Number(t.amount) || 0;
      if (isRefundTransaction(t)) {
        rawNet -= amt;
        refunds += amt;
      } else {
        rawNet += amt;
      }
    }
    return {
      totalSpent: Math.max(0, rawNet),
      categoryRefundTotal: refunds,
    };
  }, [categoryTransactions]);

  const remainingBudget = Math.max(0, budget - totalSpent);
  const utilization = budget > 0 ? (totalSpent / budget) * 100 : 0;
  const isOverBudget = budget > 0 && totalSpent > budget;

  // Pace marker & days remaining for current month
  const { pacePct, daysToGo } = useMemo(() => {
    if (!month || !/^\d{4}-\d{2}$/.test(month)) return { pacePct: null, daysToGo: null };
    const now = new Date();
    const currKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    if (month !== currKey) return { pacePct: null, daysToGo: null };
    const [yStr, mStr] = month.split('-');
    const daysInMonth = new Date(parseInt(yStr, 10), parseInt(mStr, 10), 0).getDate();
    return {
      pacePct: Math.min(98, Math.max(2, (now.getDate() / daysInMonth) * 100)),
      daysToGo: Math.max(0, daysInMonth - now.getDate()),
    };
  }, [month]);

  // Top 5 merchants (net of refunds)
  const merchantBreakdown = useMemo(() => {
    const map: Record<string, { name: string; hasMixedCase: boolean; amount: number; count: number }> = {};

    categoryTransactions.forEach(t => {
      const cleaned = normalizeMerchantPayee(t.description || 'Other');
      const payee = cleaned === 'Unspecified' ? 'Unspecified Payee' : cleaned;
      const key = payee.toLowerCase();
      const isMixed = payee !== payee.toLowerCase() && payee !== payee.toUpperCase();

      if (!map[key]) {
        map[key] = { name: payee, hasMixedCase: isMixed, amount: 0, count: 0 };
      } else if (!map[key].hasMixedCase && isMixed) {
        map[key].name = payee;
        map[key].hasMixedCase = true;
      }

      const amt = Number(t.amount) || 0;
      map[key].amount += isRefundTransaction(t) ? -amt : amt;
      if (!isRefundTransaction(t)) {
        map[key].count += 1;
      }
    });

    const list = Object.values(map).filter(m => m.amount > 0);
    list.sort((a, b) => b.amount - a.amount);
    return list.slice(0, 5);
  }, [categoryTransactions]);

  // Filtered & day-grouped transactions
  const filteredTxns = useMemo(() => {
    const base = [...categoryTransactions].sort((a, b) =>
      (b.date || '').localeCompare(a.date || '')
    );
    if (!searchTerm.trim()) return base;
    const term = searchTerm.toLowerCase();
    return base.filter(
      t =>
        t.description.toLowerCase().includes(term) ||
        (t.notes && t.notes.toLowerCase().includes(term)) ||
        (t.labels && t.labels.some(l => l.toLowerCase().includes(term)))
    );
  }, [categoryTransactions, searchTerm]);

  const groupedTxns = useMemo(() => {
    const groups: { date: string; txns: Transaction[]; dayTotal: number }[] = [];
    filteredTxns.forEach(t => {
      const d = t.date || '';
      const rawAmt = Number(t.amount) || 0;
      const amt = isRefundTransaction(t) ? -rawAmt : rawAmt;
      const last = groups[groups.length - 1];
      if (!last || last.date !== d) {
        groups.push({ date: d, txns: [t], dayTotal: amt });
      } else {
        last.txns.push(t);
        last.dayTotal += amt;
      }
    });
    return groups;
  }, [filteredTxns]);

  const heroParts = splitMoneyParts(totalSpent);
  const allTimeSuffix =
    month === 'all'
      ? ` across ${periodMultiplier} active mo${periodMultiplier === 1 ? '' : 's'}`
      : '';

  if (categories.length > 0 && !isKnownCategory && allCategoryTransactions.length === 0 && budget === 0) {
    return (
      <div
        data-testid="level3-category-view"
        className={`max-w-[1120px] mx-auto py-8 space-y-4 ${className}`}
      >
        <p className="text-heading text-foreground">Category not found</p>
        <p className="text-body text-muted-foreground">
          No category or recorded activity matches "{categoryId}".
        </p>
        <button
          type="button"
          data-testid="back-to-bucket-btn"
          onClick={() => navigate(`#/month/${month}`)}
          className="px-3.5 py-1.5 rounded-[10px] bg-surface2 hover:bg-secondary border border-border text-body font-medium text-foreground transition-colors"
        >
          ← Back to Overview
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="level3-category-view"
      className={`max-w-[1120px] mx-auto space-y-6 pb-6 ${className}`}
    >
      {/* Bare Category Hero (DRL-01: clean layout with zero cross-route layoutId collision) */}
      <div className="space-y-3 pt-1">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-surface2 flex items-center justify-center text-xl shrink-0">
            <span>{category.emoji}</span>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-label text-muted-foreground">
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: accentColor }}
              />
              <button
                type="button"
                data-testid="back-to-bucket-btn"
                onClick={() => navigate(`#/month/${month}/bucket/${bucketRouteSlug}`)}
                className="hover:text-foreground transition-colors focus-visible:ring-2 ring-ring/40 rounded"
              >
                {bucketLabel}
              </button>
            </div>
            <h2 className="text-title font-semibold tracking-tight text-foreground truncate">
              {category.name}
            </h2>
          </div>
        </div>

        <div
          data-testid="category-total-spent"
          className="text-[36px] leading-[40px] sm:text-display-l font-semibold tracking-tight tabular-nums num text-foreground"
        >
          <RollingNumber value={heroParts.whole} srSuffix={heroParts.cents} />
        </div>

        {budget > 0 ? (
          <div className="space-y-2">
            <p
              className={`text-body tabular-nums num ${
                isOverBudget ? 'text-negative font-medium' : 'text-muted-foreground'
              }`}
            >
              {isOverBudget
                ? `${formatMoney(totalSpent - budget)} over ${formatMoney(budget)} budget${allTimeSuffix}`
                : `${formatMoney(remainingBudget)} left of ${formatMoney(budget)}${allTimeSuffix}${
                    daysToGo !== null ? ` · ${daysToGo} day${daysToGo === 1 ? '' : 's'} to go` : ''
                  }`}
            </p>
            <div className="relative h-1.5 w-full bg-surface2 rounded-full overflow-hidden">
              <div
                style={{
                  width: `${Math.min(100, utilization)}%`,
                  backgroundColor: isOverBudget ? negativeColor() : accentColor,
                }}
                className="h-full rounded-full"
              />
              {pacePct !== null && (
                <div
                  style={{ left: `${pacePct}%` }}
                  className="absolute top-0 bottom-0 w-[2px] bg-faint pointer-events-none"
                  title="Today's pace"
                />
              )}
            </div>
            {hasOtherBucketTxns && (
              <p className="text-label text-muted-foreground tabular-nums num">
                Showing {bucketLabel} only ·{' '}
                <button
                  type="button"
                  data-testid="view-all-category-buckets-btn"
                  onClick={() =>
                    navigate(`#/month/${month}/category/${encodeURIComponent(category.id)}`)
                  }
                  className="text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground transition-colors focus-visible:ring-2 ring-ring/40 rounded"
                >
                  View all {category.name} ({formatMoney(allCategoryTotalSpent)})
                </button>
              </p>
            )}
          </div>
        ) : (
          <p className="text-body text-muted-foreground tabular-nums num">
            {categoryTransactions.length} transaction
            {categoryTransactions.length !== 1 ? 's' : ''}
            {scopedBucket ? ` in ${bucketLabel}` : ''}{' '}
            {month === 'all' ? 'recorded' : 'this month'}
            {hasOtherBucketTxns && (
              <>
                {' · '}
                <button
                  type="button"
                  data-testid="view-all-category-buckets-btn"
                  onClick={() =>
                    navigate(`#/month/${month}/category/${encodeURIComponent(category.id)}`)
                  }
                  className="text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground transition-colors focus-visible:ring-2 ring-ring/40 rounded"
                >
                  View all {category.name} ({formatMoney(allCategoryTotalSpent)})
                </button>
              </>
            )}
          </p>
        )}
      </div>

      {/* Daily / Monthly Bars Chart */}
      <div className="pt-4 border-t border-border">
        <DailySpendTimeline
          month={month}
          transactions={categoryTransactions}
          budget={budget}
          color={accentColor}
        />
      </div>

      {/* Top 5 Merchants ("Where") */}
      <div
        data-testid="top-merchants-breakdown"
        className="pt-4 border-t border-border space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-heading text-foreground">Where</h3>
          {categoryRefundTotal > 0 && (
            <span className="text-label text-bucket-saved tabular-nums num">
              Refunds credited: −{formatMoney(categoryRefundTotal)}
            </span>
          )}
        </div>
        {merchantBreakdown.length === 0 ? (
          <p className="text-body text-muted-foreground py-2">
            No merchants recorded {month === 'all' ? 'in this period' : 'this month'}.
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {merchantBreakdown.map((m, idx) => {
              const qParam =
                m.name === 'Unspecified Payee'
                  ? ''
                  : `&q=${encodeURIComponent(m.name)}`;
              const bucketParam = scopedBucket
                ? `&bucket=${encodeURIComponent(scopedBucket)}`
                : '';
              return (
                <button
                  key={m.name}
                  type="button"
                  data-testid={`category-merchant-btn-${idx}`}
                  onClick={() =>
                    navigate(
                      `#/transactions?month=${month}&cat=${encodeURIComponent(
                        category.id
                      )}${bucketParam}${qParam}`
                    )
                  }
                  className="w-full min-h-[44px] py-2 px-2 -mx-2 rounded-[10px] hover:bg-surface2 transition-colors flex items-center justify-between gap-3 text-body text-left focus-visible:ring-2 ring-ring/40"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium text-foreground truncate">{m.name}</span>
                    <span className="text-label text-muted-foreground tabular-nums num shrink-0">
                      {m.count} {m.count === 1 ? 'time' : 'times'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-semibold text-foreground tabular-nums num">
                      {formatMoney(m.amount)}
                    </span>
                    <ChevronRight className="w-4 h-4 text-faint" />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline Transactions */}
      <div className="pt-4 border-t border-border space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h3 className="text-heading text-foreground">Transactions</h3>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 sm:flex-initial">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
              <input
                type="text"
                data-testid="category-txn-search"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                placeholder="Search transactions…"
                className="h-8 pl-8 pr-3 rounded-[10px] bg-surface2 border border-border text-label text-foreground placeholder:text-muted-foreground focus-visible:ring-2 ring-ring/40 w-full sm:w-48 transition-colors"
              />
            </div>
            {!isCategoryMonthLocked && (
              <button
                type="button"
                data-testid="add-category-txn-btn"
                onClick={onOpenAddTxn}
                className="h-8 px-2.5 rounded-[10px] bg-surface2 hover:bg-secondary border border-border text-label font-medium text-foreground inline-flex items-center gap-1 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add</span>
              </button>
            )}
          </div>
        </div>

        {groupedTxns.length === 0 ? (
          <p className="py-6 text-body text-muted-foreground">
            {searchTerm
              ? `No transactions match "${searchTerm}".`
              : scopedBucket
                ? `No transactions recorded for this category in ${bucketLabel}.`
                : 'No transactions recorded for this category.'}
          </p>
        ) : (
          <div className="divide-y divide-border">
            {groupedTxns.map(group => (
              <div key={group.date} className="py-2 first:pt-0">
                <div className="flex items-center justify-between py-1.5 text-label font-semibold text-muted-foreground tabular-nums num">
                  <span>{formatDayGroupHeader(group.date)}</span>
                  <span>
                    {group.dayTotal >= 0
                      ? formatMoney(-group.dayTotal, { cents: true, sign: 'auto' })
                      : formatMoney(Math.abs(group.dayTotal), { cents: true, sign: 'always' })}
                  </span>
                </div>
                <div className="space-y-0.5">
                  {group.txns.map(t => {
                    const isPending = Boolean(
                      t.meta?.provisional ||
                        /\bpending\b/i.test(`${t.notes || ''} ${t.description || ''}`)
                    );
                    const isSplit = Boolean(t.meta?.orderId);
                    const needsReview = Boolean(
                      (Array.isArray(t.labels) &&
                        t.labels.some(l => l.trim().toLowerCase() === 'needs-review')) ||
                        (t.meta?.review && !t.meta.review.resolvedAt)
                    );
                    return (
                    <div
                      key={t.id}
                      tabIndex={0}
                      data-testid={`category-txn-${t.id}`}
                      onClick={() => onEditTxn?.(t)}
                      onKeyDown={e => {
                        if (
                          e.target === e.currentTarget &&
                          (e.key === 'Enter' || e.key === ' ')
                        ) {
                          e.preventDefault();
                          onEditTxn?.(t);
                        }
                      }}
                      className="min-h-[56px] px-2 -mx-2 py-2 rounded-[10px] hover:bg-surface2 focus-visible:ring-2 ring-ring/40 outline-none transition-colors flex items-center justify-between gap-3 cursor-pointer group"
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="w-8 h-8 rounded-full bg-surface2 flex items-center justify-center shrink-0 text-sm">
                          {category.emoji}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                            <span className="text-body font-medium text-foreground truncate">
                              {t.description || category.name}
                            </span>
                            {isPending && (
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-surface2 text-muted-foreground border border-border shrink-0">
                                Pending
                              </span>
                            )}
                            {isSplit && (
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-surface2 text-muted-foreground border border-border shrink-0">
                                Split
                              </span>
                            )}
                            {needsReview && (
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-warning/15 text-warning border border-warning/30 shrink-0">
                                Needs Review
                              </span>
                            )}
                          </div>
                          {(() => {
                            const subObj = t.subCategory
                              ? categories.find(c => c.id === t.subCategory) ||
                                DEFAULT_CATEGORIES.find(c => c.id === t.subCategory)
                              : undefined;
                            const accDisplay = formatAccountDisplay(resolveTransactionAccount(t));
                            const visibleTags = getVisibleUserTags(t);
                            const parts: string[] = [];
                            if (subObj) parts.push(subObj.name);
                            if (accDisplay) parts.push(accDisplay);
                            if (visibleTags.length > 0) {
                              parts.push(visibleTags.map(tag => `#${tag}`).join(' '));
                            }
                            if (parts.length === 0) return null;
                            return (
                              <div className="flex items-center gap-1.5 text-label text-muted-foreground truncate">
                                {parts.join(' · ')}
                              </div>
                            );
                          })()}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {isRefundTransaction(t) && (
                          <span className="px-1.5 py-0.5 rounded bg-bucket-saved/15 text-bucket-saved text-label font-medium">
                            Refund
                          </span>
                        )}
                        <span
                          className={`text-body font-semibold tabular-nums num ${
                            isRefundTransaction(t) ? 'text-bucket-saved' : 'text-foreground'
                          }`}
                        >
                          {isRefundTransaction(t)
                            ? formatMoney(Number(t.amount) || 0, { cents: true, sign: 'always' })
                            : formatMoney(-(Number(t.amount) || 0), { cents: true, sign: 'auto' })}
                        </span>

                        {onEditTxn && !isTransactionMonthLocked(t.date, locks) && (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              onEditTxn(t);
                            }}
                            title="Edit Transaction"
                            className="p-1.5 rounded-[8px] hover:bg-secondary text-muted-foreground hover:text-foreground focus-visible:ring-2 ring-ring/40 transition-all"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {onDeleteTxn && !isTransactionMonthLocked(t.date, locks) && (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              onDeleteTxn(t.id);
                            }}
                            title="Delete Transaction"
                            className="p-1.5 rounded-[8px] hover:bg-negative/10 text-muted-foreground hover:text-negative focus-visible:ring-2 ring-ring/40 transition-all"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="pt-1">
          <button
            type="button"
            data-testid="view-category-ledger-btn"
            onClick={() => {
              const bucketQuery = scopedBucket
                ? `?bucket=${encodeURIComponent(scopedBucket)}`
                : '';
              navigate(
                `#/month/${month}/category/${encodeURIComponent(category.id)}/transactions${bucketQuery}`
              );
            }}
            className="inline-flex items-center gap-1.5 text-body font-medium text-muted-foreground hover:text-foreground transition-colors focus-visible:ring-2 ring-ring/40 rounded px-1 -mx-1"
          >
            <span>Open in Transactions</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
