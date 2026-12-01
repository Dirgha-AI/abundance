// Legacy mesh-v01 adapter — retired and superseded by mesh/ (libp2p-based).
//
// It used to be a silent no-op (`getPeers()` returned `[]`, `start()`/`stop()`
// did nothing) that was still wired into `services/core.ts`, so a caller could
// receive an object that looked like a working mesh and quietly did nothing.
// The real mesh is `BuckyNode` (`src/mesh/node.ts`); the stub is no longer
// exposed by the service container.
//
// Every method now refuses instead of pretending, so any surviving import fails
// loudly rather than returning an empty result that reads like "no peers".

export class MeshV01RetiredError extends Error {
  constructor(method: string) {
    super(
      `BuckyMeshV01.${method}() is retired: mesh-v01 was replaced by BuckyNode (src/mesh/node.ts). ` +
        `This adapter performs no networking and must not be used.`
    )
    this.name = 'MeshV01RetiredError'
  }
}

export class BuckyMeshV01 {
  constructor(
    private readonly nodeId: string,
    private readonly bootstrapPeers: string[]
  ) {}

  getNodeId(): string { throw new MeshV01RetiredError('getNodeId') }
  getPeers(): string[] { throw new MeshV01RetiredError('getPeers') }
  async start(): Promise<void> { throw new MeshV01RetiredError('start') }
  async stop(): Promise<void> { throw new MeshV01RetiredError('stop') }
}
