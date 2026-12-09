import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

export interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  side?: 'right' | 'bottom' | 'responsive';
}

export const SheetContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  SheetContentProps
>(({ className, children, side = 'responsive', ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'fixed z-50 flex flex-col gap-3 bg-card text-card-foreground shadow-xl overflow-y-auto',
        side === 'right' &&
          'inset-y-0 right-0 h-full w-full max-w-md border-l border-border p-5',
        side === 'bottom' &&
          'inset-x-0 bottom-0 max-h-[82dvh] w-full rounded-t-2xl border-t border-border p-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))]',
        side === 'responsive' &&
          'inset-x-0 bottom-0 max-h-[82dvh] w-full rounded-t-2xl border-t border-border p-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] md:inset-y-0 md:right-0 md:left-auto md:bottom-auto md:top-0 md:h-full md:max-h-none md:w-full md:max-w-md md:rounded-none md:border-t-0 md:border-l md:p-5',
        className,
      )}
      {...props}
    >
      {side !== 'right' && (
        <div
          aria-hidden="true"
          className="mx-auto mb-0.5 h-1 w-10 shrink-0 rounded-full bg-muted-foreground/30 md:hidden"
        />
      )}
      {children}
      <DialogPrimitive.Close
        aria-label="Close drawer"
        className="absolute right-3 top-3 flex h-9 w-9 md:h-7 md:w-7 items-center justify-center rounded-md opacity-75 hover:bg-muted hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer"
      >
        <X className="h-4 w-4" />
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
));
SheetContent.displayName = 'SheetContent';

export function SheetHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col space-y-1 pr-8', className)} {...props} />;
}

export const SheetTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title ref={ref} className={cn('text-sm font-semibold', className)} {...props} />
));
SheetTitle.displayName = 'SheetTitle';

export const SheetDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-xs text-muted-foreground break-words', className)}
    {...props}
  />
));
SheetDescription.displayName = 'SheetDescription';
