/**
 * T-74 - identifiers that get interpolated into shell strings and sysfs paths.
 *
 * The jailers build commands like `readlink /sys/bus/pci/devices/${addr}/iommu_group`
 * and write through `/sys/bus/pci/devices/${addr}/driver_override`. The PCI
 * address is a fixed-shape kernel identifier, not free text, so the safe move is
 * to refuse anything that is not exactly that shape *before* it reaches a shell
 * or a path. Without the check, a value of `0000:01:00.0; rm -rf /` is a command
 * injection running as root.
 *
 * These functions are pure, so the guard is testable on a machine with no
 * hardware and no Linux.
 */

/**
 * Canonical PCI address: `domain:bus:device.function`, lowercase or uppercase
 * hex. The function field is three bits, so `.0`-`.7`; the bus and device
 * fields are eight bits each.
 */
export const PCI_ADDRESS_PATTERN = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i;

/** An IOMMU group is a non-negative decimal integer directory name. */
export const IOMMU_GROUP_PATTERN = /^\d{1,10}$/;

/** Thrown when a value that will be interpolated into a command or path is not the shape it must be. */
export class UnsafeIdentifierError extends Error {
  readonly kind: 'pci-address' | 'iommu-group';
  readonly value: string;

  constructor(kind: 'pci-address' | 'iommu-group', value: unknown, expected: string) {
    const shown = describe(value);
    super(`Refusing unsafe ${kind} ${shown}: expected ${expected}`);
    this.name = 'UnsafeIdentifierError';
    this.kind = kind;
    this.value = shown;
  }
}

/** Render a value for an error message without letting control characters into a log line. */
function describe(value: unknown): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'bigint') text = String(value);
  else text = JSON.stringify(value) ?? String(value);

  const printable = text.replace(/[\u0000-\u001f\u007f]/g, '?');
  return JSON.stringify(printable.length > 64 ? `${printable.slice(0, 64)}...` : printable);
}

export function isPciAddress(value: unknown): value is string {
  return typeof value === 'string' && PCI_ADDRESS_PATTERN.test(value);
}

export function isIommuGroup(value: unknown): value is number | string {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0;
  return typeof value === 'string' && IOMMU_GROUP_PATTERN.test(value);
}

/**
 * Assert a PCI address, returning it unchanged when safe.
 *
 * Deliberately strict: an address that has to be trimmed, uppercased or
 * "cleaned" is an address somebody typed, and this function is the boundary
 * between typed text and a root shell.
 */
export function assertPciAddress(value: unknown): string {
  if (!isPciAddress(value)) {
    throw new UnsafeIdentifierError('pci-address', value, 'a PCI address such as 0000:01:00.0');
  }
  return value;
}

/** Assert an IOMMU group id, returning it as a number. */
export function assertIommuGroup(value: unknown): number {
  if (!isIommuGroup(value)) {
    throw new UnsafeIdentifierError('iommu-group', value, 'a non-negative integer');
  }
  return typeof value === 'number' ? value : Number.parseInt(value, 10);
}
