import { describe, expect, it } from 'vitest';
import { isMeshEnabled } from '../../src/daemon/mesh-gate.js';

describe('mesh opt-in gate', () => {
  it('is off when unset', () => {
    expect(isMeshEnabled({})).toBe(false);
  });

  it('is off for false, empty and unrelated values', () => {
    expect(isMeshEnabled({ BUCKY_MESH_ENABLED: 'false' })).toBe(false);
    expect(isMeshEnabled({ BUCKY_MESH_ENABLED: '' })).toBe(false);
    expect(isMeshEnabled({ BUCKY_MESH_ENABLED: 'yes' })).toBe(false);
    expect(isMeshEnabled({ BUCKY_MESH_ENABLED: 'TRUE' })).toBe(false);
  });

  it('is on only for an explicit true or 1', () => {
    expect(isMeshEnabled({ BUCKY_MESH_ENABLED: 'true' })).toBe(true);
    expect(isMeshEnabled({ BUCKY_MESH_ENABLED: '1' })).toBe(true);
  });
});
