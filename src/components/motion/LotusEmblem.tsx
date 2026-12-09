import { motion, useReducedMotion } from 'framer-motion';

interface LotusEmblemProps {
  size?: 'sm' | 'lg';
  className?: string;
}

/**
 * Floating Obsidian & Warm Gold glass-lotus emblem for Nidhi's vault sign-in sanctuary.
 * Honors prefers-reduced-motion and keeps ambient glow strictly clipped and non-interactive.
 */
export function LotusEmblem({ size = 'lg', className = '' }: LotusEmblemProps) {
  const prefersReduced = useReducedMotion();
  const isLarge = size === 'lg';

  return (
    <div
      className={`relative inline-flex items-center justify-center select-none ${
        isLarge ? 'w-24 h-24' : 'w-12 h-12'
      } ${className}`}
    >
      {/* Ambient champagne-gold vault aura */}
      <motion.div
        aria-hidden="true"
        className="pointer-events-none absolute -inset-5 rounded-full blur-2xl"
        style={{
          background:
            'radial-gradient(circle, hsl(var(--gold-bright) / 0.22) 0%, hsl(var(--gold) / 0.08) 45%, transparent 72%)',
        }}
        animate={
          prefersReduced
            ? undefined
            : {
                scale: [0.96, 1.07, 0.96],
                opacity: [0.65, 1, 0.65],
              }
        }
        transition={
          prefersReduced
            ? undefined
            : {
                duration: 6.5,
                repeat: Infinity,
                ease: 'easeInOut',
              }
        }
      />

      {/* Frosted obsidian bezel with warm champagne-gold hairline */}
      <motion.div
        animate={prefersReduced ? undefined : { y: [-3, 3, -3] }}
        transition={
          prefersReduced
            ? undefined
            : {
                duration: 5.5,
                repeat: Infinity,
                ease: 'easeInOut',
              }
        }
        className={`relative overflow-hidden border border-[hsl(var(--gold)/0.35)] bg-[#0B0C0F] shadow-[0_12px_36px_-10px_hsl(var(--gold-bright)/0.28)] ${
          isLarge ? 'w-24 h-24 rounded-[26px]' : 'w-12 h-12 rounded-[14px]'
        }`}
      >
        <img
          src={`${import.meta.env.BASE_URL}icon-192.png`}
          alt="Nidhi emblem"
          className="w-full h-full object-cover"
          draggable={false}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-2 top-0 h-px bg-gradient-to-r from-transparent via-[hsl(var(--gold)/0.65)] to-transparent"
        />
      </motion.div>
    </div>
  );
}
