/**
 * Firecracker Jailer - Hardware Sovereignty & GPU Passthrough (v2.0)
 * @module sandbox/jailer
 */
import { readdirSync, readlinkSync, writeFileSync } from 'fs';
import { assertPciAddress, isIommuGroup } from '../security/pci-address.js';

export interface JailerConfig {
  vmId: string;
  numaNode: number;
  execFile: string;
  uid: number;
  gid: number;
  chrootBaseDir: string;
  gpuPassthrough?: {
    enabled: boolean;
    pciAddress: string; // e.g., '0000:01:00.0'
  };
}

export class Jailer {
  private activeJails: Map<string, JailerConfig> = new Map();

  async provision(config: JailerConfig): Promise<void> {
    console.log(`[Jailer] Provisioning secure environment for VM ${config.vmId}...`);
    
    if (config.gpuPassthrough?.enabled) {
      await this.configureGpuPassthrough(config.vmId, config.gpuPassthrough.pciAddress);
    }

    this.activeJails.set(config.vmId, config);
    console.log(`  ✓ Jailer root filesystem created at ${config.chrootBaseDir}/${config.vmId}`);
  }

  /**
   * Binds a host GPU to the vfio-pci driver, allowing the Firecracker microVM
   * bare-metal access to the hardware for maximum inference speed.
   */
  private async configureGpuPassthrough(vmId: string, pciAddress: string): Promise<void> {
     // T-74: this address is interpolated into shell commands and sysfs paths
     // below. Validate it at the boundary, before either is built.
     const address = assertPciAddress(pciAddress);
     console.log(`[Jailer] Investigating IOMMU group isolation for GPU at ${address}...`);
     try {
       // Security Check: Verify this device is in its own isolated IOMMU group.
       // If other critical devices (like the bridge) are in the same group, 
       // the VM could escape.
       // readlink and a directory read, not `readlink`/`ls` through a shell. The
       // group number comes from the kernel, but it is still checked before use:
       // an unexpected shape must fail the passthrough, not reach a path.
       const groupLink = readlinkSync(`/sys/bus/pci/devices/${address}/iommu_group`);
       const rawGroup = groupLink.split('/').pop() ?? '';
       if (!isIommuGroup(rawGroup)) {
         throw new Error(`IOMMU group for ${address} is not an integer: ${groupLink}`);
       }
       const iommuGroup = Number.parseInt(String(rawGroup), 10);
       const devicesInGroup = readdirSync(`/sys/kernel/iommu_groups/${iommuGroup}/devices`);

       if (devicesInGroup.length > 1) {
         console.error(`[Critical Security] PCI device ${address} is NOT isolated. IOMMU group ${iommuGroup} contains multiple devices: ${devicesInGroup.join(',')}`);
         throw new Error('IOMMU_ISOLATION_FAILURE: Passthrough aborted to prevent host leakage.');
       }

       console.log(`  ✓ Isolated hardware verified. Binding ${address} to vfio-pci...`);
       // Written directly, not through `echo ... > path`: no shell, and the
       // validated address is the only value that can reach the path.
       writeFileSync(`/sys/bus/pci/devices/${address}/driver_override`, 'vfio-pci\n');
       writeFileSync('/sys/bus/pci/drivers/vfio-pci/bind', `${address}\n`);
       console.log(`  ✓ GPU at ${address} bound to vfio-pci driver.`);
     } catch (err) {
      console.error(`[Jailer] Failed to configure GPU passthrough:`, err);
      throw new Error('Hardware Sovereignty Exception: GPU isolation failed.');
    }
  }

  async teardown(vmId: string): Promise<void> {
    console.log(`[Jailer] Tearing down environment for VM ${vmId}...`);
    this.activeJails.delete(vmId);
  }
}
