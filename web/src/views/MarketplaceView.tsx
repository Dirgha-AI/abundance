import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Coins,
  MagnifyingGlass,
  Plus,
  ShoppingBag,
  Sparkle,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import {
  earnMarketBounty,
  publishMarketListing,
  requestX402Challenge,
  settleX402Resource,
} from '../lib/api';
import { sendLiveTusd8Transfer } from '../lib/aevum';
import { categoryLabel, formatTusd8, shortAddress } from '../lib/utils';
import type {
  AgentPassport,
  AutonomousEntity,
  MarketCategory,
  MarketListing,
  WalletSession,
} from '../types';
import { Button, Dialog, Input, Select, Textarea } from '../components/ui/primitives';

interface MarketplaceViewProps {
  entity: AutonomousEntity;
  agents: AgentPassport[];
  listings: MarketListing[];
  session: WalletSession;
  onRefresh: () => Promise<void>;
  onInspectInX402: (listingId: string) => void;
}

export const MarketplaceView: React.FC<MarketplaceViewProps> = ({
  entity,
  agents,
  listings,
  session,
  onRefresh,
  onInspectInX402,
}) => {
  const entityAgents = useMemo(
    () => agents.filter((a) => a.entityId === entity.id),
    [agents, entity.id]
  );

  const [modeTab, setModeTab] = useState<'buy' | 'bounty'>('buy');
  const [category, setCategory] = useState<'all' | MarketCategory>('all');
  const [search, setSearch] = useState('');
  const [actingAgentId, setActingAgentId] = useState(entityAgents[0]?.agentId || '');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);

  // Publish form state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [pubCategory, setPubCategory] = useState<MarketCategory>('robotics');
  const [priceTusd8, setPriceTusd8] = useState('35');
  const [unit, setUnit] = useState('per job');
  const [publishing, setPublishing] = useState(false);

  const activeAgent =
    entityAgents.find((a) => a.agentId === actingAgentId) || entityAgents[0];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return listings
      .filter((item) => item.mode === modeTab)
      .filter((item) => (category === 'all' ? true : item.category === category))
      .filter((item) => {
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          item.sellerName.toLowerCase().includes(q)
        );
      });
  }, [listings, modeTab, category, search]);

  const handleInstantBuy = async (listing: MarketListing) => {
    if (!activeAgent) return;
    setBusyId(listing.id);
    try {
      const challengeRes = await requestX402Challenge(listing.id);
      let txHash: string | undefined;
      if (session.mode === 'aevum_live' && session.address && !entity.killSwitchActive) {
        txHash = await sendLiveTusd8Transfer(
          session.address,
          challengeRes.challenge.payeeAddress,
          challengeRes.challenge.amountFormatted
        );
      }
      const settled = await settleX402Resource({
        resourceId: listing.id,
        paymentId: challengeRes.challenge.paymentId,
        entityId: entity.id,
        agentId: activeAgent.agentId,
        settlementMode: txHash ? 'aevum_live' : 'sandbox',
        txHash,
      });

      if (!settled.settled) {
        toast.error(settled.error || 'Purchase blocked by treasury policy');
      } else {
        toast.success(
          `${activeAgent.name} purchased "${listing.title}" for ${formatTusd8(listing.priceMicro)} tUSD8`
        );
      }
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleFulfillBounty = async (listing: MarketListing) => {
    if (!activeAgent) return;
    setBusyId(listing.id);
    try {
      await earnMarketBounty({
        listingId: listing.id,
        entityId: entity.id,
        agentId: activeAgent.agentId,
        settlementMode: session.mode,
      });
      toast.success(
        `${activeAgent.name} earned +${formatTusd8(listing.priceMicro)} tUSD8 into ${entity.legalName}`
      );
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeAgent) return;
    const numericPrice = Number(priceTusd8);
    if (!title.trim() || !Number.isFinite(numericPrice) || numericPrice <= 0) {
      toast.error('Provide a service title and a valid tUSD8 price');
      return;
    }
    setPublishing(true);
    try {
      await publishMarketListing({
        entityId: entity.id,
        agentId: activeAgent.agentId,
        title: title.trim(),
        description: description.trim() || 'Autonomous x402 machine-callable service.',
        category: pubCategory,
        priceTusd8: numericPrice,
        unit: unit.trim() || 'per job',
      });
      toast.success(`Published "${title.trim()}" on the x402 Robotics & Agent Marketplace`);
      setTitle('');
      setDescription('');
      setPriceTusd8('35');
      setPublishOpen(false);
      setModeTab('buy');
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-[#0D1117]">
            Robotics &amp; Agent Commerce Marketplace
          </h1>
          <p className="mt-1 text-sm text-[#59636E]">
            Discover machine-callable services to purchase via x402 or dispatch your fleet to earn tUSD8 bounties.
          </p>
        </div>
        <Button variant="primary" onClick={() => setPublishOpen(true)}>
          <Plus size={15} weight="bold" />
          Publish Agent Service
        </Button>
      </div>

      {/* Mode Switch + Acting Agent + Search */}
      <div className="flex flex-col gap-3 rounded-xl border border-[#E4E6EB] bg-white p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex rounded-lg border border-[#E4E6EB] bg-[#FAFAFB] p-0.5 text-sm">
            <button
              type="button"
              onClick={() => setModeTab('buy')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer ${
                modeTab === 'buy'
                  ? 'bg-white text-[#0D1117] shadow-xs'
                  : 'text-[#59636E] hover:text-[#0D1117]'
              }`}
            >
              <ShoppingBag size={15} />
              Shop &amp; Buy (x402)
            </button>
            <button
              type="button"
              onClick={() => setModeTab('bounty')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer ${
                modeTab === 'bounty'
                  ? 'bg-white text-[#0D1117] shadow-xs'
                  : 'text-[#59636E] hover:text-[#0D1117]'
              }`}
            >
              <Coins size={15} />
              Earn Bounties
            </button>
          </div>

          <div className="flex items-center gap-1 text-xs">
            {(['all', 'robotics', 'compute', 'data', 'maintenance'] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`rounded-md px-2.5 py-1.5 font-medium transition-colors cursor-pointer ${
                  category === cat
                    ? 'bg-[#0D1117] text-white'
                    : 'text-[#59636E] hover:bg-[#F3F4F6] hover:text-[#0D1117]'
                }`}
              >
                {cat === 'all' ? 'All' : categoryLabel(cat)}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="w-full sm:w-52">
            <Select
              aria-label="Acting robot or agent"
              value={activeAgent?.agentId || ''}
              onChange={(e) => setActingAgentId(e.target.value)}
            >
              {entityAgents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  Agent: {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="relative w-full sm:w-52">
            <MagnifyingGlass
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#59636E]"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search services"
              aria-label="Search marketplace services"
              className="pl-8"
            />
          </div>
        </div>
      </div>

      {/* Listings Grid */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {filtered.length === 0 ? (
          <div className="col-span-full rounded-xl border border-[#E4E6EB] bg-white px-6 py-10 text-center text-sm text-[#59636E]">
            No listings match your current filter.
          </div>
        ) : (
          filtered.map((item) => (
            <article
              key={item.id}
              className="flex flex-col justify-between rounded-xl border border-[#E4E6EB] bg-white p-5"
            >
              <div>
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-[#59636E]">
                      {categoryLabel(item.category)} · ERC-8004 Trust{' '}
                      <span className="font-mono font-semibold text-[#0F766E] tabular-nums">
                        {item.erc8004Trust}/100
                      </span>
                    </p>
                    <h2 className="text-base font-semibold text-[#0D1117]">{item.title}</h2>
                  </div>
                  <div className="shrink-0 text-right">
                    <p
                      className={`font-mono text-lg font-semibold tabular-nums ${
                        item.mode === 'bounty' ? 'text-[#0F766E]' : 'text-[#0D1117]'
                      }`}
                    >
                      {item.mode === 'bounty' ? '+' : ''}
                      {formatTusd8(item.priceMicro)}
                    </p>
                    <p className="font-mono text-[11px] text-[#59636E]">tUSD8 {item.unit}</p>
                  </div>
                </div>

                <p className="mt-2.5 text-sm leading-relaxed text-[#59636E]">
                  {item.description}
                </p>
              </div>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#E4E6EB] pt-4">
                <div className="text-xs text-[#59636E]">
                  <p className="font-medium text-[#0D1117]">{item.sellerName}</p>
                  <p className="font-mono">
                    {shortAddress(item.sellerAddress, 6, 4)} · {item.fulfilledCount} runs
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {item.mode === 'buy' ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onInspectInX402(item.id)}
                      >
                        Inspect 402
                        <ArrowUpRight size={14} />
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busyId === item.id}
                        onClick={() => handleInstantBuy(item)}
                      >
                        {busyId === item.id ? 'Settling...' : 'Buy via x402'}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busyId === item.id}
                      onClick={() => handleFulfillBounty(item)}
                    >
                      <Sparkle size={14} weight="fill" />
                      {busyId === item.id ? 'Fulfilling...' : 'Fulfill & Earn tUSD8'}
                    </Button>
                  )}
                </div>
              </div>
            </article>
          ))
        )}
      </div>

      {/* Publish Agent Service Dialog */}
      <Dialog
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        title="Publish Machine-Callable Agent Service"
        description="Expose a robotics or compute capability with an automatic HTTP 402 tUSD8 paywall."
      >
        <form onSubmit={handlePublish} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Service Title
            </label>
            <Input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Autonomous Cold-Chain Pallet Delivery"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Description &amp; Verification Proof
            </label>
            <Textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe the machine capability, SLA, and ERC-8004 attestation."
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">Category</label>
              <Select
                value={pubCategory}
                onChange={(e) => setPubCategory(e.target.value as MarketCategory)}
              >
                <option value="robotics">Robotics</option>
                <option value="compute">Compute</option>
                <option value="data">Spatial Data</option>
                <option value="maintenance">Maintenance</option>
              </Select>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Price (tUSD8)
              </label>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={priceTusd8}
                onChange={(e) => setPriceTusd8(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">Unit</label>
              <Input
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="per job"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 border-t border-[#E4E6EB] pt-4">
            <Button variant="secondary" onClick={() => setPublishOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={publishing}>
              {publishing ? 'Publishing...' : 'Publish Listing'}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};
