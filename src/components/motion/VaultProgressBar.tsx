import { motion, useReducedMotion } from 'framer-motion';
import { softSpring } from '../../theme/motion';

interface VaultProgressBarProps {
  /** Percentage from 0 to 100 (clamped internally). */
  percent: number;
  /** CSS color string for the active fill (e.g. 'hsl(var(--c-fixed))'). */
  fillColor: string;
  /** Track height class (default 'h-1.5'). */
  heightClass?: string;
  /** Optional pace marker percentage (0–100), rendered as a crisp champagne-gold needle. */
  pacePercent?: number | null;
  /** Optional leading warm-gold specular tip for healthy utilization bars. */
  showGoldTip?: boolean;
  className?: string;
  trackClassName?: string;
  testId?: string;
}

/**
 * GPU-composited progress bar animating scaleX with softSpring physics and an optional
 * champagne-gold pace needle / catchlight tip.
 */
export function VaultProgressBar({
  percent,
  fillColor,
  heightClass = 'h-1.5',
  pacePercent = null,
  showGoldTip = false,
  className = '',
  trackClassName = 'bg-border/70',
  testId,
}: VaultProgressBarProps) {
  const prefersReduced = useReducedMotion();
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const scale = clamped / 100;

  return (
    <div
      data-testid={testId}
      className={`relative w-full ${heightClass} rounded-full ${trackClassName} overflow-hidden ${className}`}
    >
      <motion.div
        initial={prefersReduced ? false : { scaleX: 0 }}
        animate={{ scaleX: scale }}
        transition={prefersReduced ? { duration: 0 } : softSpring}
        className="h-full w-full rounded-full origin-left relative"
        style={{ backgroundColor: fillColor }}
      >
        {showGoldTip && clamped >= 6 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-0 top-0 bottom-0 w-2 rounded-full print:hidden"
            style={{
              background:
                'linear-gradient(90deg, transparent, hsl(var(--gold) / 0.85))',
            }}
          />
        )}
      </motion.div>

      {pacePercent !== null && pacePercent > 0 && pacePercent < 100 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 w-[2px] -translate-x-1/2 rounded-full"
          style={{
            left: `${Math.max(0, Math.min(100, pacePercent))}%`,
            backgroundColor: 'hsl(var(--gold))',
          }}
        />
      )}
    </div>
  );
}
