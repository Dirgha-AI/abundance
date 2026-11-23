import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export const TUSD8_UNIT = 1_000_000;

export function formatTusd8(micro: number, showSign = false): string {
  const value = micro / TUSD8_UNIT;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  if (!showSign) return formatted;
  return value >= 0 ? `+${formatted}` : `-${formatted}`;
}

export function shortAddress(address: string, head = 6, tail = 4): string {
  if (!address || address.length <= head + tail + 3) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function shortHash(hash: string): string {
  if (!hash || hash.length < 18) return hash;
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export function formatTimeShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function roleLabel(role: string): string {
  switch (role) {
    case 'robot_amr':
      return 'Warehouse AMR';
    case 'drone':
      return 'Inspection Drone';
    case 'compute_agent':
      return 'Compute Broker';
    case 'treasury_manager':
      return 'Treasury Manager';
    case 'auditor':
      return 'Compliance Auditor';
    default:
      return role;
  }
}

export function categoryLabel(category: string): string {
  switch (category) {
    case 'robotics':
      return 'Robotics';
    case 'compute':
      return 'Compute';
    case 'data':
      return 'Spatial Data';
    case 'maintenance':
      return 'Maintenance';
    default:
      return category;
  }
}
