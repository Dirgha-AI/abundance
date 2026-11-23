import React, { useMemo, useState } from 'react';
import {
  ArrowCounterClockwise,
  ArrowSquareOut,
  CheckCircle,
  Code,
  Copy,
  Cpu,
  LockSimple,
  Play,
  Plus,
  Scales,
  ShieldCheck,
  Warning,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import { advanceEscrowJob, createEscrowJob } from '../lib/api';
import { explorerTxUrl } from '../lib/aevum';
import { formatTimeShort, formatTusd8, shortAddress, shortHash } from '../lib/utils';
import type {
  AgentPassport,
  AutonomousEntity,
  EscrowJob,
  WalletSession,
} from '../types';
import { Button, Dialog, Input, Select } from '../components/ui/primitives';

interface EscrowViewProps {
  entity: AutonomousEntity;
  agents: AgentPassport[];
  escrows: EscrowJob[];
  session: WalletSession;
  onRefresh: () => Promise<void>;
}

const CONTRACT_SNIPPET = `// contracts/AbundanceTreasuryEscrow.sol — QDay Aevum (Chain 44005)
// Official tUSD8: 0x456569838f1d43009A91ebA4263147Afd7233483 (6 decimals)
function settleTaskEscrow(bytes32 taskId, bytes32 revealProofHash) external {
    Escrow storage e = escrows[taskId];
    require(e.status == EscrowStatus.Locked, "not locked");
    uint256 workerAmount   = (e.amount * 7000) / 10000; // 70% Verified Worker
    uint256 protocolAmount = (e.amount * 2000) / 10000; // 20% Abundance Protocol
    uint256 treasuryAmount = e.amount - workerAmount - protocolAmount; // 10% Treasury
    e.status = EscrowStatus.Settled;
    tusd8.transfer(e.worker, workerAmount);
    tusd8.transfer(protocolFeeRecipient, protocolAmount);
    tusd8.transfer(daoTreasuryRecipient, treasuryAmount);
}`;

export const EscrowView: React.FC<EscrowViewProps> = ({
  entity,
  agents,
  escrows,
  session,
  onRefresh,
}) => {
  const entityAgents = useMemo(
    () => agents.filter((a) => a.entityId === entity.id),
    [agents, entity.id]
  );
  const entityEscrows = useMemo(
    () => escrows.filter((e) => e.entityId === entity.id),
    [escrows, entity.id]
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [showContract, setShowContract] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [payerAgentId, setPayerAgentId] = useState(entityAgents[0]?.agentId || '');
  const [workerName, setWorkerName] = useState('Abundance H100 Node · Zurich-04');
  const [workerAddress, setWorkerAddress] = useState('0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65');
  const [description, setDescription] = useState('Reinforcement learning grasp-policy fine-tune (500 epochs)');
  const [amountTusd8, setAmountTusd8] = useState('250');
  const [creating, setCreating] = useState(false);

  const previewAmount = Math.max(0, Number(amountTusd8) || 0);
  const previewWorker = previewAmount * 0.7;
  const previewProtocol = previewAmount * 0.2;
  const previewTreasury = previewAmount - previewWorker - previewProtocol;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const numeric = Number(amountTusd8);
    if (!description.trim() || !Number.isFinite(numeric) || numeric <= 0) {
      toast.error('Provide a task description and positive tUSD8 escrow amount');
      return;
    }
    setCreating(true);
    try {
      await createEscrowJob({
        entityId: entity.id,
        payerAgentId: payerAgentId || entityAgents[0]?.agentId || entity.managerAgentId,
        workerName: workerName.trim(),
        workerAddress: workerAddress.trim(),
        description: description.trim(),
        amountTusd8: numeric,
        settlementMode: session.mode,
      });
      toast.success(`Locked ${numeric.toFixed(2)} tUSD8 in 70/20/10 verified compute escrow`);
      setCreateOpen(false);
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const handleAdvance = async (
    escrowId: string,
    action: 'execute' | 'verify' | 'settle' | 'dispute' | 'refund'
  ) => {
    setBusyId(escrowId);
    try {
      await advanceEscrowJob(escrowId, action);
      const messages: Record<typeof action, string> = {
        execute: 'Worker started execution and submitted commit hash',
        verify: 'ConsensusEngine verified commit-reveal quorum (3/3)',
        settle: 'Atomic 70/20/10 tUSD8 split settled',
        dispute: 'Dispute flagged — funds frozen pending resolution',
        refund: 'Escrowed tUSD8 refunded back to entity treasury',
      };
      toast.success(messages[action]);
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const statusText = (status: EscrowJob['status']) => {
    switch (status) {
      case 'locked':
        return { label: 'Locked in Escrow', tone: 'text-[#0D1117]' };
      case 'executing':
        return { label: 'Executing · Commit Posted', tone: 'text-[#1F40FF]' };
      case 'verifying':
        return { label: 'Consensus Verified · Ready to Settle', tone: 'text-[#0F766E]' };
      case 'settled':
        return { label: 'Settled (70/20/10)', tone: 'text-[#0F766E]' };
      case 'disputed':
        return { label: 'Disputed · Frozen', tone: 'text-[#B45309]' };
      case 'refunded':
        return { label: 'Refunded to Treasury', tone: 'text-[#59636E]' };
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-[#0D1117]">
            Verified Compute Escrow (70/20/10 Split)
          </h1>
          <p className="mt-1 text-sm text-[#59636E]">
            Lock tUSD8 against Abundance Protocol TaskManager jobs, verify via commit-reveal consensus, and split atomically.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => setShowContract((v) => !v)}>
            <Code size={15} />
            {showContract ? 'Hide Solidity' : 'Solidity Contract'}
          </Button>
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus size={15} weight="bold" />
            New Escrow Job
          </Button>
        </div>
      </div>

      {/* Collapsible Solidity Escrow Contract Reference */}
      {showContract && (
        <section className="rounded-xl border border-[#E4E6EB] bg-white">
          <div className="flex items-center justify-between border-b border-[#E4E6EB] px-5 py-3">
            <span className="font-mono text-xs font-medium text-[#0D1117]">
              contracts/AbundanceTreasuryEscrow.sol · QDay Aevum Chain 44005
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                navigator.clipboard.writeText(CONTRACT_SNIPPET);
                toast.success('Solidity snippet copied');
              }}
            >
              <Copy size={14} />
              Copy
            </Button>
          </div>
          <pre className="overflow-x-auto bg-[#FAFAFB] p-4 font-mono text-xs leading-relaxed text-[#0D1117]">
            {CONTRACT_SNIPPET}
          </pre>
        </section>
      )}

      {/* Escrow Jobs List */}
      <div className="space-y-4">
        {entityEscrows.length === 0 ? (
          <div className="rounded-xl border border-[#E4E6EB] bg-white px-6 py-10 text-center text-sm text-[#59636E]">
            No compute escrows created for {entity.legalName} yet. Click “New Escrow Job” to lock tUSD8.
          </div>
        ) : (
          entityEscrows.map((job) => {
            const st = statusText(job.status);
            const busy = busyId === job.id;
            return (
              <article
                key={job.id}
                className="rounded-xl border border-[#E4E6EB] bg-white"
              >
                <div className="flex flex-col gap-4 p-5 lg:flex-row lg:items-start lg:justify-between">
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span className="font-mono font-medium text-[#59636E]">{job.id}</span>
                      <span className="text-[#D0D7DE]">·</span>
                      <span className="font-mono text-[#59636E]">
                        Task {job.taskId.length > 16 ? shortHash(job.taskId) : job.taskId}
                      </span>
                      <span className="text-[#D0D7DE]">·</span>
                      <span className={`font-semibold ${st.tone}`}>{st.label}</span>
                    </div>
                    <h2 className="text-base font-semibold text-[#0D1117]">{job.description}</h2>
                    <p className="text-xs text-[#59636E]">
                      Worker: <strong className="font-medium text-[#0D1117]">{job.workerName}</strong>{' '}
                      <span className="font-mono">({shortAddress(job.workerAddress, 6, 4)})</span> · Created{' '}
                      {formatTimeShort(job.createdAt)}
                    </p>
                  </div>

                  <div className="shrink-0 text-left lg:text-right">
                    <p className="font-mono text-2xl font-semibold text-[#0D1117] tabular-nums">
                      {formatTusd8(job.amountMicro)}{' '}
                      <span className="text-sm font-normal text-[#59636E]">tUSD8</span>
                    </p>
                    <a
                      href={explorerTxUrl(job.settlementTxHash || job.txHash)}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1 inline-flex items-center gap-1 font-mono text-xs text-[#1F40FF] hover:underline"
                    >
                      {shortHash(job.settlementTxHash || job.txHash)}
                      <ArrowSquareOut size={12} />
                    </a>
                  </div>
                </div>

                {/* 70 / 20 / 10 Split Breakdown + Consensus Verification Proof */}
                <div className="grid grid-cols-1 divide-y divide-[#E4E6EB] border-t border-[#E4E6EB] bg-[#FAFAFB] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                  <div className="px-5 py-3">
                    <p className="text-xs text-[#59636E]">Worker Payout (70%)</p>
                    <p className="mt-0.5 font-mono text-sm font-semibold text-[#0D1117] tabular-nums">
                      {formatTusd8(job.split.workerMicro)} tUSD8
                    </p>
                  </div>
                  <div className="px-5 py-3">
                    <p className="text-xs text-[#59636E]">Abundance Protocol (20%)</p>
                    <p className="mt-0.5 font-mono text-sm font-semibold text-[#0D1117] tabular-nums">
                      {formatTusd8(job.split.protocolMicro)} tUSD8
                    </p>
                  </div>
                  <div className="px-5 py-3">
                    <p className="text-xs text-[#59636E]">DAO Treasury (10%)</p>
                    <p className="mt-0.5 font-mono text-sm font-semibold text-[#0D1117] tabular-nums">
                      {formatTusd8(job.split.treasuryMicro)} tUSD8
                    </p>
                  </div>
                  <div className="px-5 py-3">
                    <p className="text-xs text-[#59636E]">Commit-Reveal Proof</p>
                    <p className="mt-0.5 font-mono text-xs text-[#0D1117] tabular-nums">
                      {job.revealProof
                        ? `Verified (${job.consensusVotes}/3 votes)`
                        : job.commitmentHash
                        ? `Commit ${job.commitmentHash.slice(0, 12)}…`
                        : 'Pending worker commit'}
                    </p>
                  </div>
                </div>

                {/* Action Footer */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E4E6EB] px-5 py-3.5">
                  <div className="flex items-center gap-2 text-xs text-[#59636E]">
                    <Cpu size={15} className="text-[#1F40FF]" />
                    <span>
                      Lifecycle: Lock → Run Worker → Commit-Reveal Verify → Atomic 70/20/10 Settlement
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {job.status === 'locked' && (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          onClick={() => handleAdvance(job.id, 'execute')}
                        >
                          <Play size={14} weight="fill" />
                          Run Worker
                        </Button>
                        <Button
                          variant="dangerOutline"
                          size="sm"
                          disabled={busy}
                          onClick={() => handleAdvance(job.id, 'dispute')}
                        >
                          <Warning size={14} />
                          Dispute
                        </Button>
                      </>
                    )}

                    {job.status === 'executing' && (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          onClick={() => handleAdvance(job.id, 'verify')}
                        >
                          <ShieldCheck size={14} weight="fill" />
                          Verify Commit-Reveal
                        </Button>
                        <Button
                          variant="dangerOutline"
                          size="sm"
                          disabled={busy}
                          onClick={() => handleAdvance(job.id, 'dispute')}
                        >
                          <Warning size={14} />
                          Dispute
                        </Button>
                      </>
                    )}

                    {job.status === 'verifying' && (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          onClick={() => handleAdvance(job.id, 'settle')}
                        >
                          <CheckCircle size={14} weight="fill" />
                          Settle 70/20/10 Split
                        </Button>
                        <Button
                          variant="dangerOutline"
                          size="sm"
                          disabled={busy}
                          onClick={() => handleAdvance(job.id, 'dispute')}
                        >
                          <Warning size={14} />
                          Dispute
                        </Button>
                      </>
                    )}

                    {job.status === 'disputed' && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => handleAdvance(job.id, 'refund')}
                      >
                        <ArrowCounterClockwise size={14} />
                        Refund to Treasury
                      </Button>
                    )}

                    {job.status === 'settled' && (
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0F766E]">
                        <Scales size={15} />
                        Finalized on ledger
                      </span>
                    )}

                    {job.status === 'refunded' && (
                      <span className="text-xs font-medium text-[#59636E]">
                        Principal returned to {entity.legalName}
                      </span>
                    )}
                  </div>
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Create Escrow Modal */}
      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Lock New 70/20/10 Compute Escrow"
        description="Escrow tUSD8 from the entity treasury for verified autonomous compute or robotics execution."
      >
        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Sponsoring Agent
            </label>
            <Select
              value={payerAgentId || entityAgents[0]?.agentId || ''}
              onChange={(e) => setPayerAgentId(e.target.value)}
            >
              {entityAgents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name} ({a.erc8004TokenId})
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Task Specification
            </label>
            <Input
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Worker Node Name
              </label>
              <Input
                required
                value={workerName}
                onChange={(e) => setWorkerName(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Escrow Amount (tUSD8)
              </label>
              <Input
                type="number"
                min="1"
                step="0.01"
                required
                value={amountTusd8}
                onChange={(e) => setAmountTusd8(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Worker EVM Address
            </label>
            <Input
              required
              value={workerAddress}
              onChange={(e) => setWorkerAddress(e.target.value)}
              className="font-mono text-xs"
            />
          </div>

          <div className="grid grid-cols-3 divide-x divide-[#E4E6EB] rounded-lg border border-[#E4E6EB] bg-[#FAFAFB] text-center">
            <div className="p-2.5">
              <p className="text-[11px] text-[#59636E]">Worker 70%</p>
              <p className="font-mono text-xs font-semibold text-[#0D1117] tabular-nums">
                {previewWorker.toFixed(2)}
              </p>
            </div>
            <div className="p-2.5">
              <p className="text-[11px] text-[#59636E]">Protocol 20%</p>
              <p className="font-mono text-xs font-semibold text-[#0D1117] tabular-nums">
                {previewProtocol.toFixed(2)}
              </p>
            </div>
            <div className="p-2.5">
              <p className="text-[11px] text-[#59636E]">Treasury 10%</p>
              <p className="font-mono text-xs font-semibold text-[#0D1117] tabular-nums">
                {previewTreasury.toFixed(2)}
              </p>
            </div>
          </div>

          <div className="flex justify-end gap-2 border-t border-[#E4E6EB] pt-4">
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={creating}>
              <LockSimple size={15} />
              {creating ? 'Locking...' : 'Lock Escrow'}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};
