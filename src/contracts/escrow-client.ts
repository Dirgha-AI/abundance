import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  parseAbi,
  type Account,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import { abundanceTreasuryEscrowAbi } from './escrow-abi.js';

/**
 * A3.1 — a typed client for `contracts/AbundanceTreasuryEscrow.sol`.
 *
 * The ABI is generated from the Foundry artifact (`npm run gen:escrow-abi`), so
 * every call here is checked against the deployed interface. Writes simulate
 * first, then send, then wait for the receipt and require `status: success`; a
 * revert is re-thrown as an `EscrowWriteError` carrying the contract's own
 * reason string (`PAYEE_NOT_ALLOWLISTED`, `NONCE_USED`, ...), never as a bare
 * viem stack.
 */

const ESCROW_DOMAIN_NAME = 'Abundance Treasury Escrow';
const ESCROW_DOMAIN_VERSION = '1';

/** EIP-712 types for the dual-signed payment approval the escrow verifies. */
export const PAYMENT_APPROVAL_TYPES = {
  PaymentApproval: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'paymentId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

const ERROR_STRING_ABI = parseAbi(['error Error(string)']);

export interface EscrowPayment {
  entityId: Hex;
  paymentId: Hex;
  payee: Address;
  amount: bigint;
}

export interface EscrowApproval extends EscrowPayment {
  nonce: bigint;
  deadline: bigint;
}

export interface EscrowJobInput {
  jobId: Hex;
  entityId: Hex;
  worker: Address;
  amount: bigint;
  deadline: bigint;
}

export interface EscrowPolicy {
  sponsoringMember: Address;
  managerAgent: Address;
  windDownBeneficiary: Address;
  perTxCap: bigint;
  utcDayCap: bigint;
  hotPathCap: bigint;
  utcDaySpent: bigint;
  lastResetDay: bigint;
  killSwitchActive: boolean;
  exists: boolean;
  /** S4 — the job split this entity has set, inside the contract's immutable ceilings. */
  workerBps: bigint;
  protocolBps: bigint;
}

export interface PermissionlessTypedData {
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: Address;
  };
  types: typeof PAYMENT_APPROVAL_TYPES;
  primaryType: 'PaymentApproval';
  message: {
    entityId: Hex;
    paymentId: Hex;
    payee: Address;
    amount: bigint;
    nonce: bigint;
    deadline: bigint;
  };
}

export interface EscrowClientOptions {
  address: Address;
  chainId: number;
  publicClient: PublicClient;
  /** Required for writes; its account signs and pays, and must hold the tokens. */
  walletClient?: WalletClient;
  chain?: Chain;
}

export interface EscrowReceipt {
  hash: Hash;
  receipt: TransactionReceipt;
}

/** A write the escrow refused, with the contract's reason string when it gave one. */
export class EscrowWriteError extends Error {
  readonly reason?: string;
  readonly txHash?: Hash;

  constructor(message: string, options: { reason?: string; txHash?: Hash; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = 'EscrowWriteError';
    this.reason = options.reason;
    this.txHash = options.txHash;
  }
}

/**
 * The reason string the escrow reverted with, from either a `require(..., "...")`
 * or a viem simulation error. `undefined` when the failure was not a revert.
 */
export function decodeEscrowRevert(error: unknown): string | undefined {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      if (revert.reason) return revert.reason;
      const first = revert.data?.args?.[0];
      if (typeof first === 'string') return first;
    }
  }

  const data = (error as { data?: unknown })?.data;
  if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
    try {
      const decoded = decodeErrorResult({ abi: ERROR_STRING_ABI, data: data as Hex });
      return decoded.args?.[0];
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Typed escrow client. One instance speaks for one deployment on one chain; a
 * write is bound to `walletClient`'s chain, so a client built for Base Sepolia
 * cannot be pointed at another chain by an environment change at call time.
 */
export function createEscrowClient(options: EscrowClientOptions) {
  const { address, publicClient, walletClient, chainId, chain } = options;

  async function send(
    functionName: 'lockTaskEscrow' | 'settleTaskEscrow' | 'settleX402Payment' | 'settleX402PaymentWithApproval',
    args: readonly unknown[]
  ): Promise<EscrowReceipt> {
    if (!walletClient?.account) {
      throw new EscrowWriteError(`${functionName} needs a wallet client with an account`);
    }
    const walletChainId = walletClient.chain?.id;
    if (walletChainId !== undefined && walletChainId !== chainId) {
      throw new EscrowWriteError(
        `wallet is on chain ${walletChainId}, escrow client is bound to chain ${chainId}`
      );
    }
    const account = walletClient.account as Account;

    let request;
    try {
      ({ request } = await publicClient.simulateContract({
        address,
        abi: abundanceTreasuryEscrowAbi,
        functionName,
        args: args as never,
        account,
      }));
    } catch (error) {
      const reason = decodeEscrowRevert(error);
      throw new EscrowWriteError(
        `${functionName} would revert${reason ? `: ${reason}` : ''}`,
        { reason, cause: error }
      );
    }

    const hash = await walletClient.writeContract({ ...request, account, chain });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new EscrowWriteError(`${functionName} reverted after mining`, { txHash: hash });
    }
    return { hash, receipt };
  }

  return {
    address,
    chainId,

    /** The entity's caps, kill switch and control keys, as the escrow stores them. */
    async getPolicy(entityId: Hex): Promise<EscrowPolicy> {
      const raw = (await publicClient.readContract({
        address,
        abi: abundanceTreasuryEscrowAbi,
        functionName: 'entities',
        args: [entityId],
      })) as unknown as readonly [
        Address,
        Address,
        Address,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        boolean,
        boolean,
        bigint,
        bigint,
      ];
      const [
        sponsoringMember,
        managerAgent,
        windDownBeneficiary,
        perTxCap,
        utcDayCap,
        hotPathCap,
        utcDaySpent,
        lastResetDay,
        killSwitchActive,
        exists,
        workerBps,
        protocolBps,
      ] = raw;
      return {
        sponsoringMember,
        managerAgent,
        windDownBeneficiary,
        perTxCap,
        utcDayCap,
        hotPathCap,
        utcDaySpent,
        lastResetDay,
        killSwitchActive,
        exists,
        workerBps,
        protocolBps,
      };
    },

    /**
     * S3 — the contract's treasury statement: what it holds against what it owes in
     * locked escrow. `solvent` is false only if the balance no longer covers it.
     */
    async getSolvency(): Promise<{
      tokenBalance: bigint;
      obligations: bigint;
      solvent: boolean;
    }> {
      const [tokenBalance, obligations, solvent] = (await publicClient.readContract({
        address,
        abi: abundanceTreasuryEscrowAbi,
        functionName: 'solvency',
        args: [],
      })) as unknown as readonly [bigint, bigint, boolean];
      return { tokenBalance, obligations, solvent };
    },

    /** Lock a task escrow; the caller must have approved the escrow for `amount`. */
    lockTaskEscrow(input: EscrowJobInput): Promise<EscrowReceipt> {
      return send('lockTaskEscrow', [
        input.jobId,
        input.entityId,
        input.worker,
        input.amount,
        input.deadline,
      ]);
    },

    /** Settle the job's escrow to the worker, the protocol and the treasury. */
    settleTaskEscrow(input: { jobId: Hex; outputCommitment: Hex }): Promise<EscrowReceipt> {
      return send('settleTaskEscrow', [input.jobId, input.outputCommitment]);
    },

    /** One-key x402 settlement; the escrow caps it at `hotPathCap`. */
    settleX402Payment(input: EscrowPayment): Promise<EscrowReceipt> {
      return send('settleX402Payment', [input.entityId, input.paymentId, input.payee, input.amount]);
    },

    /** The typed data the sponsor and the manager each sign for a payment approval. */
    approvalTypedData(input: EscrowApproval): PermissionlessTypedData {
      return {
        domain: {
          name: ESCROW_DOMAIN_NAME,
          version: ESCROW_DOMAIN_VERSION,
          chainId,
          verifyingContract: address,
        },
        types: PAYMENT_APPROVAL_TYPES,
        primaryType: 'PaymentApproval',
        message: {
          entityId: input.entityId,
          paymentId: input.paymentId,
          payee: input.payee,
          amount: input.amount,
          nonce: input.nonce,
          deadline: input.deadline,
        },
      };
    },

    /** Sign a payment approval with the client's account (or the account given). */
    signPaymentApproval(input: EscrowApproval, account?: Account): Promise<Hex> {
      const signer = account ?? (walletClient?.account as Account | undefined);
      if (!walletClient || !signer) {
        throw new EscrowWriteError('signPaymentApproval needs a wallet client with an account');
      }
      const typedData = this.approvalTypedData(input);
      return walletClient.signTypedData({
        account: signer,
        domain: typedData.domain,
        types: typedData.types,
        primaryType: typedData.primaryType,
        message: typedData.message,
      });
    },

    /** Two-key x402 settlement, either signature order, nonce single-use. */
    settleX402PaymentWithApproval(
      input: EscrowApproval & { sponsorSignature: Hex; managerSignature: Hex }
    ): Promise<EscrowReceipt> {
      return send('settleX402PaymentWithApproval', [
        input.entityId,
        input.paymentId,
        input.payee,
        input.amount,
        input.nonce,
        input.deadline,
        input.sponsorSignature,
        input.managerSignature,
      ]);
    },
  };
}

export type EscrowClient = ReturnType<typeof createEscrowClient>;
