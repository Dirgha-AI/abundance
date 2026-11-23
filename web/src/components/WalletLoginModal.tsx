import React, { useState } from 'react';
import {
  ArrowSquareOut,
  CheckCircle,
  Copy,
  Lightning,
  Plug,
  ShieldCheck,
  Wallet,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import { AEVUM_CONFIG, connectAevumWallet, hasInjectedWallet } from '../lib/aevum';
import { formatTusd8, shortAddress } from '../lib/utils';
import type { AutonomousEntity, WalletSession } from '../types';
import { Button, Dialog, Input } from './ui/primitives';

interface WalletLoginModalProps {
  open: boolean;
  onClose: () => void;
  session: WalletSession;
  entity: AutonomousEntity;
  onSelectSandbox: () => void;
  onConnectedLive: (session: WalletSession) => void;
  onDepositCapital: (amountTusd8: number) => Promise<void>;
}

export const WalletLoginModal: React.FC<WalletLoginModalProps> = ({
  open,
  onClose,
  session,
  entity,
  onSelectSandbox,
  onConnectedLive,
  onDepositCapital,
}) => {
  const [connecting, setConnecting] = useState(false);
  const [depositAmount, setDepositAmount] = useState('5000');
  const [depositing, setDepositing] = useState(false);

  const handleConnectAevum = async () => {
    setConnecting(true);
    try {
      const result = await connectAevumWallet();
      onConnectedLive({
        mode: 'aevum_live',
        address: result.address,
        chainId: result.chainId,
        tqdayBalance: result.tqdayBalance,
        tusd8Balance: result.tusd8Balance,
        connected: true,
      });
      toast.success('Connected to QDay Aevum Testnet (Chain 44005)');
      onClose();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setConnecting(false);
    }
  };

  const handleCopy = (value: string, label: string) => {
    navigator.clipboard.writeText(value);
    toast.success(`${label} copied`);
  };

  const handleDeposit = async (e: React.FormEvent) => {
    e.preventDefault();
    const numeric = Number(depositAmount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      toast.error('Enter a positive tUSD8 deposit amount');
      return;
    }
    setDepositing(true);
    try {
      await onDepositCapital(numeric);
      toast.success(`Deposited +${numeric.toLocaleString('en-US', { minimumFractionDigits: 2 })} tUSD8 into ${entity.legalName}`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setDepositing(false);
    }
  };

  const injectedAvailable = hasInjectedWallet();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Payment Login & Treasury Wallet"
      description="Authenticate your autonomous entity treasury for QDay Aevum tUSD8 settlement or run immediately in Sandbox Mode."
      maxWidthClass="max-w-xl"
    >
      <div className="space-y-6">
        {/* Mode selector */}
        <div className="divide-y divide-[#E4E6EB] rounded-lg border border-[#E4E6EB]">
          {/* Live Aevum Option */}
          <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Wallet size={18} weight="duotone" className="text-[#1F40FF]" />
                <span className="text-sm font-semibold text-[#0D1117]">
                  Connect QDay Aevum Wallet
                </span>
                {session.mode === 'aevum_live' && session.connected && (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-[#0F766E]">
                    <CheckCircle size={14} weight="fill" /> Active
                  </span>
                )}
              </div>
              <p className="text-xs text-[#59636E]">
                Chain ID <span className="font-mono tabular-nums">44005</span> · Auto-adds QDay Aevum RPC and signs live <span className="font-mono">tUSD8</span> transfers.
              </p>
              {session.mode === 'aevum_live' && session.address && (
                <p className="font-mono text-xs text-[#0D1117] tabular-nums">
                  {shortAddress(session.address, 8, 6)} · {session.tusd8Balance ?? '0.00'} tUSD8 · {session.tqdayBalance ?? '0.0000'} tQDAY
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant={session.mode === 'aevum_live' ? 'secondary' : 'primary'}
                size="sm"
                onClick={handleConnectAevum}
                disabled={connecting}
              >
                <Plug size={15} />
                {connecting
                  ? 'Connecting...'
                  : session.mode === 'aevum_live'
                  ? 'Reconnect'
                  : injectedAvailable
                  ? 'Connect MetaMask'
                  : 'Connect Wallet'}
              </Button>
            </div>
          </div>

          {/* Sandbox Mode Option */}
          <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Lightning size={18} weight="duotone" className="text-[#0D1117]" />
                <span className="text-sm font-semibold text-[#0D1117]">
                  Instant Sandbox Mode
                </span>
                {session.mode === 'sandbox' && (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-[#0F766E]">
                    <CheckCircle size={14} weight="fill" /> Active
                  </span>
                )}
              </div>
              <p className="text-xs text-[#59636E]">
                Zero-friction autonomous settlement against the live local Abundance Bank ledger and genuine HTTP 402 gateway.
              </p>
            </div>
            <div className="shrink-0">
              <Button
                variant={session.mode === 'sandbox' ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => {
                  onSelectSandbox();
                  toast.success('Switched to Instant Sandbox Mode');
                  onClose();
                }}
              >
                {session.mode === 'sandbox' ? 'Selected' : 'Use Sandbox'}
              </Button>
            </div>
          </div>
        </div>

        {/* Network & Contract Details */}
        <div className="space-y-2.5 border-t border-[#E4E6EB] pt-5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#59636E]">
              QDay Aevum Testnet Parameters
            </h3>
            <a
              href={AEVUM_CONFIG.faucetUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs font-medium text-[#1F40FF] hover:underline"
            >
              Get Testnet tQDAY &amp; tUSD8
              <ArrowSquareOut size={13} />
            </a>
          </div>
          <dl className="divide-y divide-[#F3F4F6] text-xs">
            <div className="flex items-center justify-between py-2">
              <dt className="text-[#59636E]">RPC Endpoint</dt>
              <dd className="flex items-center gap-1.5 font-mono text-[#0D1117]">
                <span>https://rpc-test.qday.info</span>
                <button
                  type="button"
                  onClick={() => handleCopy(AEVUM_CONFIG.rpcUrl, 'RPC URL')}
                  className="text-[#59636E] hover:text-[#0D1117] cursor-pointer"
                  aria-label="Copy RPC URL"
                >
                  <Copy size={13} />
                </button>
              </dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-[#59636E]">Chain ID</dt>
              <dd className="font-mono text-[#0D1117] tabular-nums">44005 (0xabe5)</dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-2">
              <dt className="shrink-0 text-[#59636E]">Official tUSD8 ERC-20</dt>
              <dd className="flex min-w-0 items-center gap-1.5 font-mono text-[#0D1117]">
                <span className="truncate">{AEVUM_CONFIG.tusd8Contract}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(AEVUM_CONFIG.tusd8Contract, 'tUSD8 contract')}
                  className="shrink-0 text-[#59636E] hover:text-[#0D1117] cursor-pointer"
                  aria-label="Copy tUSD8 contract address"
                >
                  <Copy size={13} />
                </button>
              </dd>
            </div>
            <div className="flex items-center justify-between py-2">
              <dt className="text-[#59636E]">Active Treasury Account</dt>
              <dd className="flex items-center gap-1.5 font-mono text-[#0D1117] tabular-nums">
                <span>{shortAddress(entity.treasuryAddress, 10, 6)}</span>
                <span className="text-[#59636E]">·</span>
                <span className="font-semibold">{formatTusd8(entity.tusd8BalanceMicro)} tUSD8</span>
              </dd>
            </div>
          </dl>
        </div>

        {/* Deposit Capital into Active Entity */}
        <form onSubmit={handleDeposit} className="space-y-3 border-t border-[#E4E6EB] pt-5">
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} className="text-[#0F766E]" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#59636E]">
              Fund Entity Treasury ({entity.charterId})
            </h3>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Input
                type="number"
                min="1"
                step="0.01"
                value={depositAmount}
                onChange={(e) => setDepositAmount(e.target.value)}
                aria-label="Deposit amount in tUSD8"
                className="pr-16 font-mono tabular-nums"
              />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-[#59636E]">
                tUSD8
              </span>
            </div>
            <Button type="submit" variant="secondary" disabled={depositing}>
              {depositing ? 'Crediting...' : 'Deposit Capital'}
            </Button>
          </div>
        </form>
      </div>
    </Dialog>
  );
};
