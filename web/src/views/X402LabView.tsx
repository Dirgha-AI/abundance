import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowSquareOut,
  CheckCircle,
  Code,
  Play,
  Prohibit,
  ShieldCheck,
  TerminalWindow,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import { explorerTxUrl, sendLiveTusd8Transfer } from '../lib/aevum';
import { requestX402Challenge, settleX402Resource } from '../lib/api';
import { formatTusd8, shortAddress, shortHash } from '../lib/utils';
import type {
  AgentPassport,
  AutonomousEntity,
  LedgerTransaction,
  MarketListing,
  WalletSession,
  X402Challenge,
} from '../types';
import { Button, Select } from '../components/ui/primitives';

interface X402LabViewProps {
  entity: AutonomousEntity;
  agents: AgentPassport[];
  listings: MarketListing[];
  session: WalletSession;
  preselectedListingId?: string | null;
  onRefresh: () => Promise<void>;
}

type StepState = 'idle' | 'active' | 'done' | 'blocked';

interface ProtocolRun {
  steps: {
    request: StepState;
    challenge: StepState;
    policy: StepState;
    settlement: StepState;
    delivery: StepState;
  };
  challenge?: X402Challenge;
  protocolHeader?: string | null;
  challengeStatus?: number;
  settleStatus?: number;
  receiptHeader?: string | null;
  transaction?: LedgerTransaction;
  resource?: Record<string, unknown>;
  error?: string;
}

const INITIAL_RUN: ProtocolRun = {
  steps: {
    request: 'idle',
    challenge: 'idle',
    policy: 'idle',
    settlement: 'idle',
    delivery: 'idle',
  },
};

export const X402LabView: React.FC<X402LabViewProps> = ({
  entity,
  agents,
  listings,
  session,
  preselectedListingId,
  onRefresh,
}) => {
  const entityAgents = useMemo(
    () => agents.filter((a) => a.entityId === entity.id),
    [agents, entity.id]
  );
  const buyListings = useMemo(() => listings.filter((l) => l.mode === 'buy'), [listings]);

  const [selectedAgentId, setSelectedAgentId] = useState(entityAgents[0]?.agentId || '');
  const [selectedListingId, setSelectedListingId] = useState(
    preselectedListingId || buyListings[0]?.id || ''
  );
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState<ProtocolRun>(INITIAL_RUN);
  const [showRawWire, setShowRawWire] = useState(true);

  useEffect(() => {
    if (entityAgents.length > 0 && !entityAgents.some((a) => a.agentId === selectedAgentId)) {
      setSelectedAgentId(entityAgents[0].agentId);
    }
  }, [entityAgents, selectedAgentId]);

  useEffect(() => {
    if (preselectedListingId && buyListings.some((l) => l.id === preselectedListingId)) {
      setSelectedListingId(preselectedListingId);
    }
  }, [preselectedListingId, buyListings]);

  const selectedListing = buyListings.find((l) => l.id === selectedListingId) || buyListings[0];
  const selectedAgent = entityAgents.find((a) => a.agentId === selectedAgentId) || entityAgents[0];

  const handleRunX402 = async () => {
    if (!selectedListing || !selectedAgent) return;
    setRunning(true);
    setRun({
      steps: {
        request: 'active',
        challenge: 'idle',
        policy: 'idle',
        settlement: 'idle',
        delivery: 'idle',
      },
    });

    try {
      // Stage 1 & 2: Genuine HTTP 402 Challenge
      const challengeRes = await requestX402Challenge(selectedListing.id);
      setRun({
        steps: {
          request: 'done',
          challenge: 'done',
          policy: 'active',
          settlement: 'idle',
          delivery: 'idle',
        },
        challenge: challengeRes.challenge,
        protocolHeader: challengeRes.protocolHeader,
        challengeStatus: challengeRes.httpStatus,
      });

      // Optional live on-chain tUSD8 transfer when connected in aevum_live mode
      let liveTxHash: string | undefined;
      if (session.mode === 'aevum_live' && session.address && !entity.killSwitchActive) {
        try {
          liveTxHash = await sendLiveTusd8Transfer(
            session.address,
            challengeRes.challenge.payeeAddress,
            challengeRes.challenge.amountFormatted
          );
        } catch (walletErr) {
          toast.error(`Wallet signature declined: ${(walletErr as Error).message}`);
          setRun((prev) => ({
            ...prev,
            steps: { ...prev.steps, policy: 'done', settlement: 'blocked' },
            error: (walletErr as Error).message,
          }));
          setRunning(false);
          return;
        }
      }

      // Stage 3, 4, 5: Policy gate + tUSD8 settlement + 200 OK resource delivery
      const settleRes = await settleX402Resource({
        resourceId: selectedListing.id,
        paymentId: challengeRes.challenge.paymentId,
        entityId: entity.id,
        agentId: selectedAgent.agentId,
        settlementMode: liveTxHash ? 'aevum_live' : 'sandbox',
        txHash: liveTxHash,
      });

      if (!settleRes.settled) {
        setRun({
          steps: {
            request: 'done',
            challenge: 'done',
            policy: 'blocked',
            settlement: 'idle',
            delivery: 'idle',
          },
          challenge: challengeRes.challenge,
          protocolHeader: challengeRes.protocolHeader,
          challengeStatus: challengeRes.httpStatus,
          settleStatus: settleRes.httpStatus,
          transaction: settleRes.transaction,
          error: settleRes.error || 'Blocked by entity treasury policy',
        });
        toast.error(settleRes.error || 'Payment blocked by treasury policy');
        await onRefresh();
        return;
      }

      setRun({
        steps: {
          request: 'done',
          challenge: 'done',
          policy: 'done',
          settlement: 'done',
          delivery: 'done',
        },
        challenge: challengeRes.challenge,
        protocolHeader: challengeRes.protocolHeader,
        challengeStatus: challengeRes.httpStatus,
        settleStatus: settleRes.httpStatus,
        receiptHeader: settleRes.receiptHeader,
        transaction: settleRes.transaction,
        resource: settleRes.resource,
      });
      toast.success(
        `x402 settled ${challengeRes.challenge.amountFormatted} tUSD8 to ${challengeRes.challenge.payeeName}`
      );
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
      setRun((prev) => ({ ...prev, error: (err as Error).message }));
    } finally {
      setRunning(false);
    }
  };

  const stepItems: Array<{
    key: keyof ProtocolRun['steps'];
    num: string;
    title: string;
    detail: string;
  }> = [
    {
      key: 'request',
      num: '01',
      title: 'Machine Request',
      detail: selectedListing ? `GET ${selectedListing.endpointPath}` : 'Select a service',
    },
    {
      key: 'challenge',
      num: '02',
      title: 'HTTP 402 Challenge',
      detail: run.challenge
        ? `${run.challenge.amountFormatted} tUSD8 · Chain ${run.challenge.chainId}`
        : 'Server replies 402 Payment Required',
    },
    {
      key: 'policy',
      num: '03',
      title: 'ERC-8004 & Policy Gate',
      detail: run.error
        ? run.error
        : run.challenge
        ? `Payee ${run.challenge.payeeErc8004Id} · ${run.challenge.payeeSettlementCount} settled payment(s) on record`
        : 'Kill switch, caps & payee settlement history',
    },
    {
      key: 'settlement',
      num: '04',
      title: 'tUSD8 Settlement',
      detail: run.receiptHeader
        ? `Receipt ${shortHash(run.receiptHeader)}`
        : session.mode === 'aevum_live'
        ? 'QDay Aevum on-chain ERC-20 transfer'
        : 'Instant Sandbox atomic debit',
    },
    {
      key: 'delivery',
      num: '05',
      title: '200 OK Delivery',
      detail: run.resource ? 'Machine payload unlocked' : 'Signed access token & telemetry',
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-[#0D1117]">
            Machine-to-Machine x402 Payment Workflow
          </h1>
          <p className="mt-1 text-sm text-[#59636E]">
            Execute a live HTTP 402 challenge-response flow with ERC-8004 payee verification and Delaware AIC policy checks.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowRawWire((v) => !v)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[#59636E] hover:text-[#0D1117] cursor-pointer"
        >
          <Code size={15} />
          {showRawWire ? 'Hide HTTP wire trace' : 'Show HTTP wire trace'}
        </button>
      </div>

      {/* Control Bar */}
      <section className="rounded-xl border border-[#E4E6EB] bg-white p-5">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-12 md:items-end">
          <div className="md:col-span-4">
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Paying Robot / Agent
            </label>
            <Select
              aria-label="Paying Robot or Agent"
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
            >
              {entityAgents.map((agent) => (
                <option key={agent.agentId} value={agent.agentId}>
                  {agent.name} ({agent.erc8004TokenId})
                </option>
              ))}
            </Select>
          </div>

          <div className="md:col-span-5">
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Target Machine Service (HTTP 402 Endpoint)
            </label>
            <Select
              aria-label="Target Machine Service"
              value={selectedListingId}
              onChange={(e) => setSelectedListingId(e.target.value)}
            >
              {buyListings.map((listing) => (
                <option key={listing.id} value={listing.id}>
                  {listing.title} — {formatTusd8(listing.priceMicro)} tUSD8
                </option>
              ))}
            </Select>
          </div>

          <div className="md:col-span-3">
            <Button
              variant="primary"
              className="w-full"
              onClick={handleRunX402}
              disabled={running || !selectedListing || !selectedAgent}
            >
              <Play size={15} weight="fill" />
              {running ? 'Settling...' : 'Run x402 Payment'}
            </Button>
          </div>
        </div>

        {selectedListing && (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[#E4E6EB] pt-3.5 text-xs text-[#59636E]">
            <span>
              Payee: <strong className="font-medium text-[#0D1117]">{selectedListing.sellerName}</strong>
            </span>
            <span>·</span>
            <span className="font-mono">{shortAddress(selectedListing.sellerAddress, 8, 6)}</span>
            <span>·</span>
            <span>
              Price:{' '}
              <strong className="font-mono font-semibold text-[#0D1117] tabular-nums">
                {formatTusd8(selectedListing.priceMicro)} tUSD8
              </strong>{' '}
              {selectedListing.unit}
            </span>
            <span>·</span>
            <span>
              <strong className="font-mono text-[#0F766E] tabular-nums">
                {selectedListing.fulfilledCount}
              </strong>{' '}
              fulfilments
            </span>
          </div>
        )}
      </section>

      {/* 5-Stage Protocol Stepper */}
      <section className="rounded-xl border border-[#E4E6EB] bg-white">
        <div className="grid grid-cols-1 divide-y divide-[#E4E6EB] md:grid-cols-5 md:divide-x md:divide-y-0">
          {stepItems.map((item) => {
            const st = run.steps[item.key];
            return (
              <div key={item.key} className="p-4">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-medium text-[#59636E]">{item.num}</span>
                  {st === 'done' && <CheckCircle size={16} weight="fill" className="text-[#0F766E]" />}
                  {st === 'blocked' && <Prohibit size={16} weight="fill" className="text-[#B91C1C]" />}
                  {st === 'active' && (
                    <ArrowRight size={15} className="text-[#1F40FF]" />
                  )}
                </div>
                <p
                  className={`mt-2 text-sm font-semibold ${
                    st === 'blocked'
                      ? 'text-[#B91C1C]'
                      : st === 'done'
                      ? 'text-[#0D1117]'
                      : 'text-[#59636E]'
                  }`}
                >
                  {item.title}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[#59636E] break-words">
                  {item.detail}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      {/* Policy Evaluation + Result Outcome */}
      {run.transaction && (
        <section className="rounded-xl border border-[#E4E6EB] bg-white p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2.5">
              {run.transaction.status === 'settled' ? (
                <ShieldCheck size={20} weight="duotone" className="text-[#0F766E]" />
              ) : (
                <Prohibit size={20} weight="duotone" className="text-[#B91C1C]" />
              )}
              <div>
                <h2 className="text-sm font-semibold text-[#0D1117]">
                  {run.transaction.status === 'settled'
                    ? `Payment Settled — HTTP ${run.settleStatus}`
                    : `Payment Blocked by Policy — HTTP ${run.settleStatus}`}
                </h2>
                <p className="text-xs text-[#59636E]">
                  {run.challenge && (
                    <>
                      Confirmation-of-Payee Checksum:{' '}
                      <span className="font-mono text-[#0D1117]">{run.challenge.payeeChecksum}</span>
                    </>
                  )}
                </p>
              </div>
            </div>

            {run.transaction.status === 'settled' && (
              <a
                href={explorerTxUrl(run.transaction.txHash)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-[#1F40FF] hover:underline"
              >
                {shortHash(run.transaction.txHash)}
                <ArrowSquareOut size={13} />
              </a>
            )}
          </div>

          <div className="mt-4 grid grid-cols-1 gap-2 border-t border-[#E4E6EB] pt-4 sm:grid-cols-2 lg:grid-cols-3">
            {run.transaction.policyChecks.map((check, i) => (
              <div key={i} className="flex items-start gap-2 text-xs">
                {check.passed ? (
                  <CheckCircle size={15} weight="fill" className="mt-0.5 shrink-0 text-[#0F766E]" />
                ) : (
                  <Prohibit size={15} weight="fill" className="mt-0.5 shrink-0 text-[#B91C1C]" />
                )}
                <div>
                  <p className="font-medium text-[#0D1117]">{check.rule}</p>
                  <p className="text-[#59636E]">{check.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Raw HTTP Wire Trace Inspector */}
      {showRawWire && (
        <section className="rounded-xl border border-[#E4E6EB] bg-white">
          <div className="flex items-center justify-between border-b border-[#E4E6EB] px-5 py-3">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#59636E]">
              <TerminalWindow size={15} />
              Live HTTP x402 Wire Trace
            </div>
            <span className="font-mono text-xs text-[#59636E]">
              {run.protocolHeader || 'x402-aevum/1.0'}
            </span>
          </div>
          <div className="grid grid-cols-1 divide-y divide-[#E4E6EB] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
            <div className="p-4">
              <p className="mb-2 font-mono text-xs font-medium text-[#59636E]">
                1. Challenge Response ({run.challengeStatus ? `HTTP ${run.challengeStatus}` : 'Awaiting run'})
              </p>
              <pre className="max-h-72 overflow-auto rounded-lg bg-[#FAFAFB] p-3 font-mono text-xs leading-relaxed text-[#0D1117]">
                {run.challenge
                  ? JSON.stringify(
                      {
                        status: run.challengeStatus,
                        headers: { 'X-PAYMENT-PROTOCOL': run.protocolHeader },
                        challenge: run.challenge,
                      },
                      null,
                      2
                    )
                  : '// Click "Run x402 Payment" to trigger a live HTTP 402 challenge from /api/x402/resource/:id'}
              </pre>
            </div>
            <div className="p-4">
              <p className="mb-2 font-mono text-xs font-medium text-[#59636E]">
                2. Settled Payload ({run.settleStatus ? `HTTP ${run.settleStatus}` : 'Awaiting settlement'})
              </p>
              <pre className="max-h-72 overflow-auto rounded-lg bg-[#FAFAFB] p-3 font-mono text-xs leading-relaxed text-[#0D1117]">
                {run.resource
                  ? JSON.stringify(
                      {
                        status: run.settleStatus,
                        headers: { 'X-PAYMENT-RECEIPT': run.receiptHeader },
                        resource: run.resource,
                      },
                      null,
                      2
                    )
                  : run.error
                  ? JSON.stringify({ status: run.settleStatus || 403, error: run.error }, null, 2)
                  : '// Retries the same endpoint with X-PAYMENT header and returns unlocked machine payload'}
              </pre>
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
