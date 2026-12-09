const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-0';

const focusRingInset =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50';

const controlInteraction =
  'transition-[border-color,background-color,box-shadow] duration-[140ms] ease-[var(--ease-out)] hover:border-foreground/30 focus-visible:border-foreground aria-invalid:border-danger aria-invalid:hover:border-danger aria-invalid:focus-visible:border-danger aria-invalid:focus-visible:ring-danger/20 disabled:hover:border-input';

const surfaceInteraction =
  'transition-[background-color,color,border-color,box-shadow,opacity] duration-[140ms] ease-[var(--ease-out)]';

// Small pressable surfaces (close buttons) share one hover tone.
const subtleHover = 'hover:bg-surface-subtle hover:text-foreground active:bg-border';

export { controlInteraction, focusRing, focusRingInset, subtleHover, surfaceInteraction };
