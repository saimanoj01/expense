import React, { useState } from 'react';
import { motion, useMotionTemplate, useMotionValue, useReducedMotion } from 'framer-motion';

interface SpotlightButtonProps
  extends Omit<
    React.ComponentPropsWithoutRef<typeof motion.button>,
    'children'
  > {
  children: React.ReactNode;
  spotlightRadius?: number;
}

/**
 * Interactive card button with zero-re-render cursor-tracked champagne-gold spotlight sheen
 * on fine-pointer hover devices and subtle tactile press detent.
 */
export function SpotlightButton({
  children,
  className = '',
  spotlightRadius = 220,
  onPointerMove,
  onPointerEnter,
  onPointerLeave,
  ...rest
}: SpotlightButtonProps) {
  const prefersReduced = useReducedMotion();
  const mouseX = useMotionValue(0);
  const mouseY = useMotionValue(0);
  const [hovered, setHovered] = useState(false);

  const background = useMotionTemplate`radial-gradient(${spotlightRadius}px circle at ${mouseX}px ${mouseY}px, hsl(var(--gold) / ${
    hovered && !prefersReduced ? 0.11 : 0
  }), transparent 72%)`;

  const handlePointerMove: React.PointerEventHandler<HTMLButtonElement> = e => {
    if (!prefersReduced && e.pointerType === 'mouse') {
      const rect = e.currentTarget.getBoundingClientRect();
      mouseX.set(e.clientX - rect.left);
      mouseY.set(e.clientY - rect.top);
    }
    onPointerMove?.(e);
  };

  const handlePointerEnter: React.PointerEventHandler<HTMLButtonElement> = e => {
    if (!prefersReduced && e.pointerType === 'mouse') {
      const rect = e.currentTarget.getBoundingClientRect();
      mouseX.set(e.clientX - rect.left);
      mouseY.set(e.clientY - rect.top);
      setHovered(true);
    }
    onPointerEnter?.(e);
  };

  const handlePointerLeave: React.PointerEventHandler<HTMLButtonElement> = e => {
    setHovered(false);
    onPointerLeave?.(e);
  };

  return (
    <motion.button
      {...rest}
      whileTap={prefersReduced ? undefined : { scale: 0.988 }}
      onPointerMove={handlePointerMove}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      className={`relative overflow-hidden ${className}`}
    >
      <motion.span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 transition-opacity duration-200 print:hidden"
        style={{ background }}
      />
      <div className="relative z-10 w-full">{children}</div>
    </motion.button>
  );
}
