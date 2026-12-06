import React, { useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowSquareOut,
  ArrowUpRight,
  CheckCircle,
  Copy,
  MagnifyingGlass,
  Prohibit,
  Robot,
  ShieldWarning,
  Wallet,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import { AEVUM_CONFIG, explorerTxUrl } from '../lib/aevum';
import {
  formatTimeShort,
  formatTusd8,
  roleLabel,
  shortAddress,
  shortHash,
} from '../lib/utils';
import type {
  AgentPassport,
  AutonomousEntity,
  EscrowJob,
  LedgerTransaction,
  WalletSession,
} from '../types';
import { Button, Input } from '../components/ui/primitives';

interface TreasuryViewProps {
  entity: AutonomousEntity;
  agents: AgentPassport[];
  escrows: EscrowJob[];
  ledger: LedgerTransaction[];
  session: WalletSession;
  onOpenWalletModal: () => void;
  onNavigate: (tab: 'budget' | 'x402' | 'marketplace' | 'escrow' | 'payroll' | 'charter') => void;
}

export const TreasuryView: React.FC<TreasuryViewProps> = ({
  entity,
  agents,
  escrows,
  ledger,
  session,
  onOpenWalletModal,
  onNavigate,
}) => {
  const [search, setSearch] = useState('');
  const [protocolFilter, setProtocolFilter] = useState<string>('all');
  const [expandedTxId, setExpandedTxId] = useState<string | null>(null);

  const entityAgents = useMemo(
    () => agents.filter((a) => a.entityId === entity.id),
    [agents, entity.id]
  );

  const activeEscrowLockedMicro = useMemo(
    () =>
      escrows
        .filter(
          (e) =>
            e.entityId === entity.id &&
            ['locked', 'executing', 'verifying', 'disputed'].includes(e.status)
        )
        .reduce((sum, e) => sum + e.amountMicro, 0),
    [escrows, entity.id]
  );

  const totalEarnedMicro = useMemo(
    () => entityAgents.reduce((sum, a) => sum + a.earnedTotalMicro, 0),
    [entityAgents]
  );

  const entityLedger = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ledger
      .filter((tx) => tx.entityId === entity.id)
      .filter((tx) => (protocolFilter === 'all' ? true : tx.protocol === protocolFilter))
      .filter((tx) => {
        if (!q) return true;
        return (
          tx.description.toLowerCase().includes(q) ||
          tx.counterparty.toLowerCase().includes(q) ||
          tx.agentName.toLowerCase().includes(q) ||
          tx.txHash.toLowerCase().includes(q)
        );
      });
  }, [ledger, entity.id, protocolFilter, search]);

  const dailyPct =
    entity.dailySpendLimitMicro > 0
      ? Math.min(100, Math.round((entity.dailySpentMicro / entity.dailySpendLimitMicro) * 100))
      : 0;

  const copyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  };

  return (
    <div className="space-y-8">
      {/* Hero Treasury Summary Card */}
      <section className="rounded-xl border border-[#E4E6EB] bg-white">
        <div className="flex flex-col gap-6 p-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wider text-[#59636E]">
              Autonomous Treasury Account · {entity.charterId}
            </p>
            <div className="flex flex-wrap items-baseline gap-3">
              <span className="font-mono text-4xl font-semibold tracking-tight text-[#0D1117] tabular-nums">
                {formatTusd8(entity.tusd8BalanceMicro)}
              </span>
              <span className="font-mono text-base font-medium text-[#59636E]">tUSD8</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#59636E]">
              <span>{entity.jurisdiction}</span>
              <span>·</span>
              <button
                type="button"
                onClick={() => copyText(entity.treasuryAddress, 'Treasury address')}
                className="inline-flex items-center gap-1 font-mono text-[#0D1117] hover:text-[#1F40FF] cursor-pointer"
              >
                {shortAddress(entity.treasuryAddress, 8, 6)}
                <Copy size={12} />
              </button>
              <span>·</span>
              <span>
                Settlement:{' '}
                <strong className="font-medium text-[#0D1117]">
                  {session.mode === 'aevum_live' ? 'QDay Aevum Live' : 'Sandbox Ledger'}
                </strong>
              </span>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2 lg:flex-nowrap">
            <Button variant="primary" onClick={() => onNavigate('x402')}>
              Send x402 Payment
              <ArrowRight size={15} />
            </Button>
            <Button variant="secondary" onClick={onOpenWalletModal}>
              <Wallet size={15} />
              Wallet &amp; Deposit
            </Button>
            <a
              href={AEVUM_CONFIG.faucetUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#E4E6EB] bg-white px-3.5 text-sm font-medium text-[#0D1117] hover:bg-[#F3F4F6]"
            >
              Aevum Faucet
              <ArrowSquareOut size={14} className="text-[#59636E]" />
            </a>
          </div>
        </div>

        {/* Key Account Metrics Strip (1px hairline dividers, no nested cards) */}
        <div className="grid grid-cols-1 divide-y divide-[#E4E6EB] border-t border-[#E4E6EB] sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-4">
          <div className="px-6 py-4">
            <div className="flex items-center justify-between text-xs text-[#59636E]">
              <span>Daily Spend Used</span>
              <span className="font-mono tabular-nums">{dailyPct}%</span>
            </div>
            <p className="mt-1 font-mono text-base font-semibold text-[#0D1117] tabular-nums">
              {formatTusd8(entity.dailySpentMicro)}{' '}
              <span className="text-xs font-normal text-[#59636E]">
                / {formatTusd8(entity.dailySpendLimitMicro)}
              </span>
            </p>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#F3F4F6]">
              <div
                className="h-full rounded-full bg-[#1F40FF] transition-all duration-300"
                style={{ width: `${dailyPct}%` }}
              />
            </div>
            <button
              type="button"
              onClick={() => onNavigate('budget')}
              className="mt-2 text-xs font-medium text-[#1F40FF] hover:underline cursor-pointer"
            >
              View budget policy
            </button>
          </div>

          <div className="px-6 py-4">
            <p className="text-xs text-[#59636E]">Per-Transaction Cap</p>
            <p className="mt-1 font-mono text-base font-semibold text-[#0D1117] tabular-nums">
              {formatTusd8(entity.perTxLimitMicro)} <span className="text-xs font-normal text-[#59636E]">tUSD8</span>
            </p>
            <p className="mt-1 text-xs text-[#59636E]">
              {entity.enforceAllowlist ? 'Allowlist strict mode' : 'Open (allowlist or prior settlement)'}
            </p>
          </div>

          <div className="px-6 py-4">
            <p className="text-xs text-[#59636E]">Locked in 70/20/10 Escrow</p>
            <p className="mt-1 font-mono text-base font-semibold text-[#0D1117] tabular-nums">
              {formatTusd8(activeEscrowLockedMicro)} <span className="text-xs font-normal text-[#59636E]">tUSD8</span>
            </p>
            <button
              type="button"
              onClick={() => onNavigate('escrow')}
              className="mt-1 text-xs font-medium text-[#1F40FF] hover:underline cursor-pointer"
            >
              Manage compute escrows
            </button>
          </div>

          <div className="px-6 py-4">
            <p className="text-xs text-[#59636E]">Fleet Revenue Earned</p>
            <p className="mt-1 font-mono text-base font-semibold text-[#0F766E] tabular-nums">
              +{formatTusd8(totalEarnedMicro)} <span className="text-xs font-normal text-[#59636E]">tUSD8</span>
            </p>
            <button
              type="button"
              onClick={() => onNavigate('marketplace')}
              className="mt-1 text-xs font-medium text-[#1F40FF] hover:underline cursor-pointer"
            >
              Browse open bounties
            </button>
          </div>
        </div>
      </section>

      {/* Authorized Autonomous Agents & Robots */}
      <section className="space-y-3">
        <div className="flex items-baseline justify-between">
          <div>
            <h2 className="text-base font-semibold text-[#0D1117]">
              Authorized Agent &amp; Robot Wallets
            </h2>
            <p className="text-sm text-[#59636E]">
              ERC-8004 registered signers authorized to spend and earn under {entity.legalName}.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('charter')}
            className="text-xs font-medium text-[#1F40FF] hover:underline cursor-pointer"
          >
            Edit charter rules
          </button>
        </div>

        <div className="overflow-x-auto rounded-xl border border-[#E4E6EB] bg-white">
          <table className="w-full min-w-[680px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-[#E4E6EB] bg-[#FAFAFB] text-xs font-medium uppercase tracking-wider text-[#59636E]">
                <th className="px-5 py-3">Agent / Robot</th>
                <th className="px-5 py-3">ERC-8004 Passport</th>
                <th className="px-5 py-3">Wallet</th>
                <th className="px-5 py-3 text-right">Validation</th>
                <th className="px-5 py-3 text-right">Spent Today</th>
                <th className="px-5 py-3 text-right">Total Earned</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E6EB]">
              {entityAgents.map((agent) => (
                <tr key={agent.agentId} className="hover:bg-[#FAFAFB]">
                  <td className="px-5 py-3.5">
                    <div className="flex items-center gap-2.5">
                      <Robot size={17} weight="duotone" className="shrink-0 text-[#1F40FF]" />
                      <div>
                        <p className="font-medium text-[#0D1117]">{agent.name}</p>
                        <p className="text-xs text-[#59636E]">
                          {roleLabel(agent.role)} · {agent.validationMethod}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-[#0D1117]">
                    {agent.erc8004TokenId}
                  </td>
                  <td className="px-5 py-3.5 font-mono text-xs text-[#59636E]">
                    {shortAddress(agent.walletAddress, 6, 4)}
                  </td>
                  <td className="px-5 py-3.5 text-right font-mono text-xs font-medium text-[#0F766E] tabular-nums">
                    {agent.validationMethod}
                  </td>
                  <td className="px-5 py-3.5 text-right font-mono text-xs text-[#0D1117] tabular-nums">
                    {formatTusd8(agent.spentTodayMicro)} tUSD8
                  </td>
                  <td className="px-5 py-3.5 text-right font-mono text-xs font-medium text-[#0F766E] tabular-nums">
                    +{formatTusd8(agent.earnedTotalMicro)} tUSD8
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Real-Time Settlement Ledger */}
      <section className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-[#0D1117]">Settlement Ledger</h2>
            <p className="text-sm text-[#59636E]">
              Every outbound x402 payment, escrow lock, payroll dispatch, and policy block.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-60">
              <MagnifyingGlass
                size={15}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#59636E]"
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search ledger or tx hash"
                aria-label="Search ledger transactions"
                className="pl-8"
              />
            </div>
            <div className="flex items-center rounded-lg border border-[#E4E6EB] bg-white p-0.5 text-xs">
              {[
                { id: 'all', label: 'All' },
                { id: 'x402', label: 'x402' },
                { id: 'escrow_70_20_10', label: 'Escrow' },
                { id: 'payroll', label: 'Payroll' },
                { id: 'bounty_earn', label: 'Earned' },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setProtocolFilter(item.id)}
                  className={`rounded-md px-2.5 py-1.5 font-medium transition-colors cursor-pointer ${
                    protocolFilter === item.id
                      ? 'bg-[#0D1117] text-white'
                      : 'text-[#59636E] hover:text-[#0D1117]'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-[#E4E6EB] bg-white">
          <table className="w-full min-w-[740px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-[#E4E6EB] bg-[#FAFAFB] text-xs font-medium uppercase tracking-wider text-[#59636E]">
                <th className="px-5 py-3">Transaction</th>
                <th className="px-5 py-3">Initiating Agent</th>
                <th className="px-5 py-3">Protocol · Status</th>
                <th className="px-5 py-3 text-right">Amount (tUSD8)</th>
                <th className="px-5 py-3 text-right">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E6EB]">
              {entityLedger.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-sm text-[#59636E]">
                    No transactions match this filter yet.
                  </td>
                </tr>
              ) : (
                entityLedger.map((tx) => {
                  const isInbound = tx.direction === 'inbound' || tx.direction === 'refund';
                  const isBlocked = tx.status === 'blocked';
                  const isExpanded = expandedTxId === tx.id;
                  return (
                    <React.Fragment key={tx.id}>
                      <tr
                        onClick={() => setExpandedTxId(isExpanded ? null : tx.id)}
                        className="cursor-pointer hover:bg-[#FAFAFB]"
                      >
                        <td className="px-5 py-3.5">
                          <div className="flex items-start gap-2.5">
                            <span className="mt-0.5 shrink-0">
                              {isBlocked ? (
                                <Prohibit size={16} className="text-[#B91C1C]" />
                              ) : isInbound ? (
                                <ArrowDownLeft size={16} className="text-[#0F766E]" />
                              ) : (
                                <ArrowUpRight size={16} className="text-[#0D1117]" />
                              )}
                            </span>
                            <div>
                              <p className="font-medium text-[#0D1117]">{tx.description}</p>
                              <p className="text-xs text-[#59636E]">
                                {tx.counterparty} · {formatTimeShort(tx.timestamp)}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-5 py-3.5 text-xs text-[#59636E]">{tx.agentName}</td>
                        <td className="whitespace-nowrap px-5 py-3.5 text-xs">
                          <span className="font-mono text-[#59636E]">{tx.protocol}</span>
                          <span className="mx-1.5 text-[#D0D7DE]">·</span>
                          <span
                            className={
                              isBlocked
                                ? 'font-medium text-[#B91C1C]'
                                : 'font-medium text-[#0F766E]'
                            }
                          >
                            {isBlocked ? 'Blocked' : 'Settled'}
                          </span>
                        </td>
                        <td
                          className={`whitespace-nowrap px-5 py-3.5 text-right font-mono text-sm font-semibold tabular-nums ${
                            isBlocked
                              ? 'text-[#B91C1C] line-through'
                              : isInbound
                              ? 'text-[#0F766E]'
                              : 'text-[#0D1117]'
                          }`}
                        >
                          {isInbound ? '+' : '-'}
                          {formatTusd8(tx.amountMicro)}
                        </td>
                        <td className="whitespace-nowrap px-5 py-3.5 text-right font-mono text-xs">
                          {isBlocked ? (
                            <span className="text-[#59636E]">Policy Denied</span>
                          ) : (
                            <a
                              href={explorerTxUrl(tx.txHash)}
                              target="_blank"
                              rel="noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-1 whitespace-nowrap text-[#1F40FF] hover:underline"
                            >
                              {shortHash(tx.txHash)}
                              <ArrowSquareOut size={12} />
                            </a>
                          )}
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr className="bg-[#FAFAFB]">
                          <td colSpan={5} className="px-5 py-3">
                            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                              <span className="font-semibold text-[#59636E]">Policy Checks:</span>
                              {tx.policyChecks.map((chk, idx) => (
                                <span
                                  key={idx}
                                  className={`inline-flex items-center gap-1 ${
                                    chk.passed ? 'text-[#0F766E]' : 'text-[#B91C1C]'
                                  }`}
                                >
                                  {chk.passed ? (
                                    <CheckCircle size={13} weight="fill" />
                                  ) : (
                                    <ShieldWarning size={13} weight="fill" />
                                  )}
                                  <strong>{chk.rule}:</strong> {chk.detail}
                                </span>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
