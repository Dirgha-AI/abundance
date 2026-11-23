import React, { useEffect } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { X } from '@phosphor-icons/react';
import { cn } from '../../lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F40FF] focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
  {
    variants: {
      variant: {
        primary: 'bg-[#1F40FF] text-white hover:bg-[#1733D6]',
        secondary: 'bg-white text-[#0D1117] border border-[#E4E6EB] hover:bg-[#F3F4F6]',
        ghost: 'text-[#59636E] hover:bg-[#F3F4F6] hover:text-[#0D1117]',
        danger: 'bg-[#B91C1C] text-white hover:bg-[#991B1B]',
        dangerOutline: 'bg-white text-[#B91C1C] border border-[#FECACA] hover:bg-[#FEF2F2]',
      },
      size: {
        sm: 'h-8 px-3 text-xs',
        md: 'h-9 px-4 text-sm',
        lg: 'h-10 px-5 text-sm',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'md',
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button: React.FC<ButtonProps> = ({
  className,
  variant,
  size,
  type = 'button',
  ...props
}) => (
  <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />
);

export const Input: React.FC<React.InputHTMLAttributes<HTMLInputElement>> = ({
  className,
  ...props
}) => (
  <input
    className={cn(
      'h-9 w-full rounded-lg border border-[#E4E6EB] bg-white px-3 text-sm text-[#0D1117] placeholder:text-[#8C959F] focus:border-[#1F40FF] focus:outline-none focus:ring-2 focus:ring-[#1F40FF]/15 disabled:bg-[#F3F4F6] disabled:text-[#59636E]',
      className
    )}
    {...props}
  />
);

export const Select: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = ({
  className,
  ...props
}) => (
  <select
    className={cn(
      'h-9 w-full rounded-lg border border-[#E4E6EB] bg-white px-3 text-sm text-[#0D1117] focus:border-[#1F40FF] focus:outline-none focus:ring-2 focus:ring-[#1F40FF]/15',
      className
    )}
    {...props}
  />
);

export const Textarea: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({
  className,
  ...props
}) => (
  <textarea
    className={cn(
      'w-full rounded-lg border border-[#E4E6EB] bg-white px-3 py-2 text-sm text-[#0D1117] placeholder:text-[#8C959F] focus:border-[#1F40FF] focus:outline-none focus:ring-2 focus:ring-[#1F40FF]/15',
      className
    )}
    {...props}
  />
);

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  danger?: boolean;
  ariaLabel: string;
}

export const Switch: React.FC<SwitchProps> = ({
  checked,
  onCheckedChange,
  disabled,
  danger,
  ariaLabel,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    disabled={disabled}
    onClick={() => onCheckedChange(!checked)}
    className={cn(
      'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1F40FF] focus-visible:ring-offset-1 cursor-pointer disabled:opacity-50',
      checked
        ? danger
          ? 'bg-[#B91C1C] border-[#B91C1C]'
          : 'bg-[#1F40FF] border-[#1F40FF]'
        : 'bg-[#E4E6EB] border-[#D0D7DE]'
    )}
  >
    <span
      className={cn(
        'pointer-events-none block h-4.5 w-4.5 rounded-full bg-white shadow-xs transition-transform duration-150',
        checked ? 'translate-x-5.5' : 'translate-x-0.5'
      )}
    />
  </button>
);

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  maxWidthClass?: string;
}

export const Dialog: React.FC<DialogProps> = ({
  open,
  onClose,
  title,
  description,
  children,
  maxWidthClass = 'max-w-lg',
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D1117]/40 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          'w-full rounded-xl border border-[#E4E6EB] bg-white shadow-lg max-h-[90vh] overflow-y-auto',
          maxWidthClass
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[#E4E6EB] px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#0D1117]">{title}</h2>
            {description && <p className="mt-0.5 text-sm text-[#59636E]">{description}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-md p-1.5 text-[#59636E] hover:bg-[#F3F4F6] hover:text-[#0D1117] cursor-pointer"
          >
            <X size={16} weight="bold" />
          </button>
        </div>
        <div className="px-6 py-5">{children}</div>
      </div>
    </div>
  );
};
