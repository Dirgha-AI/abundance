import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Bank,
  Cpu,
  Key,
  Lightning,
  LockSimple,
  ShieldCheck,
  Wallet,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import {
  connectAevumWallet,
  hasInjectedWallet,
  signWalletLoginMessage,
} from '../lib/aevum';
import {
  fetchAuthStatus,
  loginSandbox,
  loginWithPassword,
  requestWalletNonce,
  setupFirstRunAdmin,
  verifyWalletSignature,
} from '../lib/api';
import type { AuthSession, AuthStatus, WalletSession } from '../types';
import { Button, Input } from '../components/ui/primitives';
import { PWAInstallButton } from '../components/PWAInstall';

interface LoginViewProps {
  onAuthenticated: (
    token: string,
    session: AuthSession,
    walletUpdate?: WalletSession
  ) => void;
}

export const LoginView: React.FC<LoginViewProps> = ({ onAuthenticated }) => {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [busyMode, setBusyMode] = useState<'wallet' | 'password' | 'sandbox' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    fetchAuthStatus()
      .then((s) => {
        setStatus(s);
        if (s.adminEmailHint) {
          setEmail(s.adminEmailHint);
        }
      })
      .catch(() => {
        setStatus({ requiresSetup: true, envConfigured: false, adminEmailHint: null });
      });
  }, []);

  const handleWalletSignIn = async () => {
    setErrorMsg(null);
    setBusyMode('wallet');
    try {
      const wallet = await connectAevumWallet();
      const challenge = await requestWalletNonce(wallet.address);
      const signature = await signWalletLoginMessage(wallet.address, challenge.message);
      const auth = await verifyWalletSignature({
        address: wallet.address,
        signature,
      });
      toast.success('Verified QDay Aevum wallet signature');
      onAuthenticated(auth.token, auth.session, {
        mode: 'aevum_live',
        address: wallet.address,
        chainId: wallet.chainId,
        tqdayBalance: wallet.tqdayBalance,
        tusd8Balance: wallet.tusd8Balance,
        connected: true,
      });
    } catch (err) {
      const msg = (err as Error).message;
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setBusyMode(null);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBusyMode('password');
    try {
      const result = status?.requiresSetup
        ? await setupFirstRunAdmin({
            email: email.trim(),
            password,
            displayName: displayName.trim() || undefined,
          })
        : await loginWithPassword({
            email: email.trim(),
            password,
          });
      toast.success(
        status?.requiresSetup
          ? 'Operator account secured and signed in'
          : 'Signed in to Abundance Bank'
      );
      onAuthenticated(result.token, result.session);
    } catch (err) {
      const msg = (err as Error).message;
      setErrorMsg(msg);
    } finally {
      setBusyMode(null);
    }
  };

  const handleSandboxAccess = async () => {
    setErrorMsg(null);
    setBusyMode('sandbox');
    try {
      const result = await loginSandbox();
      toast.success('Entered Sandbox Evaluation Mode');
      onAuthenticated(result.token, result.session);
    } catch (err) {
      const msg = (err as Error).message;
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setBusyMode(null);
    }
  };

  const injectedAvailable = hasInjectedWallet();
  const isSetup = Boolean(status?.requiresSetup);

  return (
    <div className="min-h-screen bg-[#FAFAFB] text-[#0D1117]">
      {/* Top Institutional Header */}
      <header className="border-b border-[#E4E6EB] bg-white">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-8">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-[#1F40FF] text-white">
              <Bank size={16} weight="bold" />
            </div>
            <span className="font-display text-sm font-bold tracking-tight text-[#0D1117]">
              Abundance Bank
            </span>
            <span className="hidden text-xs text-[#59636E] sm:inline">
              · Zero-Human Treasury
            </span>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden font-mono text-xs text-[#59636E] sm:inline">
              QDay Aevum · Chain 44005
            </span>
            <PWAInstallButton />
          </div>
        </div>
      </header>

      {/* Main Split Workspace */}
      <main className="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-10 sm:px-8 lg:grid-cols-12 lg:items-center lg:py-16">
        {/* Left Institutional Overview */}
        <div className="space-y-8 lg:col-span-6">
          <div className="space-y-3">
            <p className="font-mono text-xs font-medium uppercase tracking-wider text-[#1F40FF]">
              Abundance Protocol · tUSD8 Treasury Infrastructure
            </p>
            <h1 className="font-display text-3xl font-bold leading-tight tracking-tight text-[#0D1117] sm:text-4xl">
              Autonomous banking for durable AI agents and zero-human companies.
            </h1>
            <p className="max-w-xl text-base leading-relaxed text-[#59636E]">
              Operate stablecoin treasuries, machine-to-machine HTTP x402 commerce, and
              70/20/10 verified compute escrow under a Delaware AIC regulatory sandbox wrapper.
            </p>
          </div>

          <div className="divide-y divide-[#E4E6EB] border-y border-[#E4E6EB]">
            <div className="flex items-start gap-3.5 py-4">
              <Key size={19} weight="duotone" className="mt-0.5 shrink-0 text-[#1F40FF]" />
              <div>
                <p className="text-sm font-semibold text-[#0D1117]">
                  Cryptographic Wallet &amp; Operator Sessions
                </p>
                <p className="mt-0.5 text-sm text-[#59636E]">
                  Sign in with EIP-191 QDay Aevum wallet proofs or server-hashed operator
                  credentials backed by revocable Bearer tokens.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3.5 py-4">
              <Cpu size={19} weight="duotone" className="mt-0.5 shrink-0 text-[#1F40FF]" />
              <div>
                <p className="text-sm font-semibold text-[#0D1117]">
                  Agentic x402 Payments &amp; 70/20/10 Compute Escrow
                </p>
                <p className="mt-0.5 text-sm text-[#59636E]">
                  Robots and AI brokers discover services, check payee settlement history, and
                  settle tUSD8 atomically after commit-reveal consensus.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3.5 py-4">
              <ShieldCheck size={19} weight="duotone" className="mt-0.5 shrink-0 text-[#0F766E]" />
              <div>
                <p className="text-sm font-semibold text-[#0D1117]">
                  Programmable Spend Guardrails &amp; Instant Kill Switch
                </p>
                <p className="mt-0.5 text-sm text-[#59636E]">
                  Enforce per-transaction caps, daily velocity limits, payee allowlists, and
                  immediate treasury freeze with an exportable audit log.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Right Sign-In Card */}
        <div className="lg:col-span-6 lg:pl-6">
          <div className="rounded-xl border border-[#E4E6EB] bg-white p-6 sm:p-8">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-semibold text-[#0D1117]">
                {isSetup ? 'Claim Sponsoring Member Access' : 'Sign in to Abundance Bank'}
              </h2>
              <p className="text-sm text-[#59636E]">
                {isSetup
                  ? 'First-run workspace: set your operator password, connect a QDay Aevum wallet, or explore in Sandbox Mode.'
                  : 'Authenticate with your QDay Aevum wallet or sponsoring member credentials.'}
              </p>
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="mt-4 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs font-medium text-[#B91C1C]"
              >
                {errorMsg}
              </div>
            )}

            {/* 1. Cryptographic Wallet SIWE Login */}
            <div className="mt-6">
              <Button
                variant="primary"
                size="lg"
                className="w-full"
                onClick={handleWalletSignIn}
                disabled={busyMode !== null}
              >
                <Wallet size={17} />
                {busyMode === 'wallet'
                  ? 'Awaiting Wallet Signature...'
                  : injectedAvailable
                  ? 'Sign In with QDay Aevum Wallet (SIWE)'
                  : 'Connect QDay Aevum Wallet (SIWE)'}
              </Button>
              <p className="mt-1.5 text-center font-mono text-[11px] text-[#59636E]">
                EIP-191 single-use nonce · Zero gas required to authenticate
              </p>
            </div>

            <div className="my-6 flex items-center gap-3">
              <div className="h-px flex-1 bg-[#E4E6EB]" />
              <span className="text-xs font-medium text-[#59636E]">
                {isSetup ? 'or set operator password' : 'or operator credentials'}
              </span>
              <div className="h-px flex-1 bg-[#E4E6EB]" />
            </div>

            {/* 2. Operator Password Claim / Login */}
            <form onSubmit={handlePasswordSubmit} className="space-y-3.5">
              {isSetup && (
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                    Sponsoring Member / Organization
                  </label>
                  <Input
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="e.g. Dirgha Robotics Capital LLC"
                  />
                </div>
              )}

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                  Operator Email
                </label>
                <Input
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="treasury@company.ai"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                  {isSetup ? 'Create Password (min. 8 characters)' : 'Password'}
                </label>
                <Input
                  type="password"
                  required
                  minLength={isSetup ? 8 : 1}
                  autoComplete={isSetup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                />
              </div>

              <Button
                type="submit"
                variant="secondary"
                size="lg"
                className="w-full"
                disabled={busyMode !== null}
              >
                <LockSimple size={16} />
                {busyMode === 'password'
                  ? 'Authenticating...'
                  : isSetup
                  ? 'Create Operator Account & Enter'
                  : 'Sign In with Credentials'}
              </Button>
            </form>

            <div className="my-6 flex items-center gap-3">
              <div className="h-px flex-1 bg-[#E4E6EB]" />
              <span className="text-xs font-medium text-[#59636E]">instant evaluation</span>
              <div className="h-px flex-1 bg-[#E4E6EB]" />
            </div>

            {/* 3. Scoped Sandbox Mode Access */}
            <Button
              variant="ghost"
              size="lg"
              className="w-full border border-[#E4E6EB] bg-[#FAFAFB] text-[#0D1117] hover:bg-[#F3F4F6]"
              onClick={handleSandboxAccess}
              disabled={busyMode !== null}
            >
              <Lightning size={16} weight="duotone" className="text-[#1F40FF]" />
              {busyMode === 'sandbox'
                ? 'Opening Sandbox Treasury...'
                : 'Continue in Sandbox Evaluation Mode'}
              <ArrowRight size={15} />
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
};
