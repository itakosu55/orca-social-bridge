import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold transition-colors tabular-nums',
  {
    variants: {
      variant: {
        default: 'border-border bg-secondary text-secondary-foreground',
        ok: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
        warn: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
        err: 'border-red-500/40 bg-red-500/14 text-red-700 dark:text-red-300',
        info: 'border-blue-500/35 bg-blue-500/12 text-blue-700 dark:text-blue-300',
        outline: 'border-border bg-transparent text-muted-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
