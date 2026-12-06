import React, { useCallback, useEffect, useState } from 'react';
import {
  Bank,
  Buildings,
  CalendarCheck,
  Cpu,
  List,
  ShieldCheck,
  ShieldWarning,
  SignOut,
  Storefront,
  Swap,
  Wallet,
  X,
} from '@phosphor-icons/react';
import { Toaster, toast } from 'sonner';
import {
  fetchBankState,
  logoutSession,
  setAuthToken,
  setUnauthorizedHandler,
  updateEntityPolicy,
} from './lib/api';
import { formatTusd8, shortAddress } from './lib/utils';
import type { AuthSession, BankSnapshot, WalletSession } from './types';
import { Button, Select } from './components/ui/primitives';
import { WalletLoginModal } from './components/WalletLoginModal';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstall';
import { LoginView } from './views/LoginView';
import { TreasuryView } from './views/TreasuryView';
import { BudgetPolicyView } from './views/BudgetPolicyView';
import { X402LabView } from './views/X402LabView';
import { MarketplaceView } from './views/MarketplaceView';
import { EscrowView } from './views/EscrowView';
import { PayrollView } from './views/PayrollView';
import { CharterView } from './views/CharterView';

type NavTab = 'treasury' | 'budget' | 'x402' | 'marketplace' | 'escrow' | 'payroll' | 'charter';

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  shortTitle: string;
  icon: React.ComponentType<{ size?: number; weight?: 'regular' | 'duotone' | 'fill' }>;
}> = [
  { id: 'treasury', label: 'Treasury Account', shortTitle: 'Treasury', icon: Bank },
  { id: 'budget', label: 'Budget Policy', shortTitle: 'Budget Policy', icon: ShieldCheck },
  { id: 'x402', label: 'x402 Payment Lab', shortTitle: 'x402 Workflow', icon: Swap },
  { id: 'marketplace', label: 'Agent Marketplace', shortTitle: 'Marketplace', icon: Storefront },
  { id: 'escrow', label: '70/20/10 Escrow', shortTitle: 'Compute Escrow', icon: Cpu },
  { id: 'payroll', label: 'Autonomous Payroll', shortTitle: 'Payroll', icon: CalendarCheck },
  { id: 'charter', label: 'Entity & Charter', shortTitle: 'Delaware AIC', icon: Buildings },
];

export const App: React.FC = () => {
  const [authSession, setAuthSession] = useState<AuthSession | null>(null);
  const [snapshot, setSnapshot] = useState<BankSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('treasury');
  const [activeEntityId, setActiveEntityId] = useState<string>('');
  const [preselectedListingId, setPreselectedListingId] = useState<string | null>(null);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [session, setSession] = useState<WalletSession>({
    mode: 'sandbox',
    address: null,
    chainId: 44005,
    tqdayBalance: null,
    tusd8Balance: null,
    connected: false,
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchBankState();
      setSnapshot(data);
      setLoadError(null);
      setActiveEntityId((prev) => {
        if (prev && data.entities.some((e) => e.id === prev)) return prev;
        return data.entities[0]?.id || '';
      });
    } catch (err) {
      setLoadError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthSession(null);
      setSnapshot(null);
      toast.error('Session expired. Please sign in again.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (authSession) {
      refresh();
    }
  }, [authSession, refresh]);

  const handleAuthenticated = (
    token: string,
    nextAuthSession: AuthSession,
    walletUpdate?: WalletSession
  ) => {
    setAuthToken(token);
    setAuthSession(nextAuthSession);
    if (walletUpdate) {
      setSession(walletUpdate);
    }
  };

  const handleSignOut = async () => {
    await logoutSession();
    setAuthSession(null);
    setSnapshot(null);
    setMobileMenuOpen(false);
    setActiveTab('treasury');
    toast.success('Signed out of Abundance Bank');
  };

  const activeEntity =
    snapshot?.entities.find((e) => e.id === activeEntityId) || snapshot?.entities[0] || null;

  const handleDepositCapital = async (amountTusd8: number) => {
    if (!activeEntity) return;
    await updateEntityPolicy(activeEntity.id, { depositTusd8: amountTusd8 });
    await refresh();
  };

  const handleInspectInX402 = (listingId: string) => {
    setPreselectedListingId(listingId);
    setActiveTab('x402');
  };

  // Dedicated Login Page Gate
  if (!authSession) {
    return (
      <>
        <Toaster position="bottom-right" richColors closeButton />
        <OfflineIndicator />
        <LoginView onAuthenticated={handleAuthenticated} />
      </>
    );
  }

  const currentNav = NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];

  const roleSubtitle =
    authSession.role === 'sponsoring_admin'
      ? 'Sponsoring Member'
      : authSession.role === 'wallet_operator'
      ? 'Aevum Wallet Signer'
      : 'Sandbox Evaluator';

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col">
      {/* Brand Wordmark */}
      <div className="flex h-14 items-center justify-between border-b border-[#E4E6EB] px-5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-[#1F40FF] text-white">
            <Bank size={16} weight="bold" />
          </div>
          <div>
            <p className="font-display text-sm font-bold leading-none tracking-tight text-[#0D1117]">
              Abundance Bank
            </p>
            <p className="mt-0.5 text-[11px] leading-none text-[#59636E]">Zero-Human Treasury</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="rounded-md p-1 text-[#59636E] hover:bg-[#F3F4F6] lg:hidden cursor-pointer"
          aria-label="Close navigation menu"
        >
          <X size={18} />
        </button>
      </div>

      {/* Entity Switcher */}
      {snapshot && activeEntity && (
        <div className="border-b border-[#E4E6EB] p-4">
          <label className="mb-1.5 block text-[11px] font-medium uppercase tracking-wider text-[#59636E]">
            Active AI Entity
          </label>
          <Select
            aria-label="Select autonomous entity"
            value={activeEntity.id}
            onChange={(e) => {
              setActiveEntityId(e.target.value);
              setMobileMenuOpen(false);
            }}
          >
            {snapshot.entities.map((ent) => (
              <option key={ent.id} value={ent.id}>
                {ent.legalName}
              </option>
            ))}
          </Select>
          <div className="mt-2.5 flex items-center justify-between gap-2 font-mono text-[11px] text-[#59636E] tabular-nums">
            <span className="truncate">{activeEntity.charterId}</span>
            <span className="shrink-0 font-semibold text-[#0D1117]">
              {formatTusd8(activeEntity.tusd8BalanceMicro)} tUSD8
            </span>
          </div>
        </div>
      )}

      {/* Primary Navigation */}
      <nav aria-label="Primary navigation" className="flex-1 space-y-1 p-3">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const selected = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveTab(item.id);
                setMobileMenuOpen(false);
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors duration-150 cursor-pointer ${
                selected
                  ? 'bg-[#1F40FF]/8 text-[#1F40FF]'
                  : 'text-[#59636E] hover:bg-[#F3F4F6] hover:text-[#0D1117]'
              }`}
            >
              <Icon size={18} weight={selected ? 'duotone' : 'regular'} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Operator Session + Sign Out Footer */}
      <div className="border-t border-[#E4E6EB] p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-[#0D1117]">
              {authSession.displayName}
            </p>
            <p className="truncate text-[11px] text-[#59636E]">{roleSubtitle}</p>
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            aria-label="Sign out"
            title="Sign out"
            className="rounded-md p-1.5 text-[#59636E] hover:bg-[#F3F4F6] hover:text-[#0D1117] cursor-pointer"
          >
            <SignOut size={16} />
          </button>
        </div>
        <p className="mt-2.5 border-t border-[#F3F4F6] pt-2.5 font-mono text-[11px] text-[#59636E]">
          QDay Aevum · Chain 44005
        </p>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#FAFAFB] text-[#0D1117]">
      <Toaster position="bottom-right" richColors closeButton />
      <OfflineIndicator />

      {/* Mobile Drawer Overlay */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-[#0D1117]/40 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        >
          <aside
            className="h-full w-64 border-r border-[#E4E6EB] bg-white"
            onClick={(e) => e.stopPropagation()}
          >
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      <div className="flex min-h-screen">
        {/* Desktop Persistent Sidebar */}
        <aside className="hidden w-64 shrink-0 border-r border-[#E4E6EB] bg-white lg:block">
          <div className="sticky top-0 h-screen">{renderSidebarContent()}</div>
        </aside>

        {/* Main Workspace Column */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Top Header */}
          <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b border-[#E4E6EB] bg-white/95 px-4 backdrop-blur-xs sm:px-8">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="rounded-md border border-[#E4E6EB] p-1.5 text-[#0D1117] hover:bg-[#F3F4F6] lg:hidden cursor-pointer"
                aria-label="Open navigation menu"
              >
                <List size={18} />
              </button>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-[#0D1117]">
                  {currentNav.label}
                  {activeEntity && (
                    <span className="hidden font-normal text-[#59636E] sm:inline">
                      {' '}
                      · {activeEntity.legalName}
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <PWAInstallButton />
              <span className="hidden font-mono text-xs text-[#59636E] md:inline">
                {session.mode === 'aevum_live' && session.address
                  ? `Aevum 44005 · ${shortAddress(session.address, 6, 4)}`
                  : 'Sandbox · Aevum 44005'}
              </span>
              <Button
                variant={session.mode === 'aevum_live' ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => setWalletModalOpen(true)}
              >
                <Wallet size={15} />
                {session.mode === 'aevum_live' && session.address
                  ? shortAddress(session.address, 5, 4)
                  : 'Wallet'}
              </Button>
            </div>
          </header>

          {/* Kill Switch Alert Strip */}
          {activeEntity?.killSwitchActive && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#B91C1C] sm:px-8">
              <div className="flex items-center gap-2 font-medium">
                <ShieldWarning size={16} weight="fill" />
                <span>
                  Emergency Kill Switch is ENGAGED for {activeEntity.legalName} — all outbound autonomous tUSD8 payments are currently blocked.
                </span>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await updateEntityPolicy(activeEntity.id, { killSwitchActive: false });
                  toast.success('Kill Switch disarmed');
                  await refresh();
                }}
                className="font-semibold underline hover:no-underline cursor-pointer"
              >
                Disarm now
              </button>
            </div>
          )}

          {/* Workspace Content */}
          <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-7 sm:px-8">
            {loading && !snapshot ? (
              <div className="rounded-xl border border-[#E4E6EB] bg-white p-8 text-sm text-[#59636E]">
                Loading Abundance Bank treasury ledger…
              </div>
            ) : loadError || !snapshot || !activeEntity ? (
              <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-6 text-sm text-[#B91C1C]">
                <p className="font-semibold">Unable to reach Abundance Bank API</p>
                <p className="mt-1">{loadError || 'No autonomous entity loaded.'}</p>
                <Button variant="secondary" size="sm" className="mt-4" onClick={refresh}>
                  Retry
                </Button>
              </div>
            ) : (
              <>
                {activeTab === 'treasury' && (
                  <TreasuryView
                    entity={activeEntity}
                    agents={snapshot.agents}
                    escrows={snapshot.escrows}
                    ledger={snapshot.ledger}
                    session={session}
                    onOpenWalletModal={() => setWalletModalOpen(true)}
                    onNavigate={(tab) => setActiveTab(tab)}
                  />
                )}
                {activeTab === 'budget' && (
                  <BudgetPolicyView
                    entity={activeEntity}
                    ledger={snapshot.ledger}
                    onNavigate={(tab) => setActiveTab(tab)}
                  />
                )}
                {activeTab === 'x402' && (
                  <X402LabView
                    entity={activeEntity}
                    agents={snapshot.agents}
                    listings={snapshot.listings}
                    session={session}
                    preselectedListingId={preselectedListingId}
                    onRefresh={refresh}
                  />
                )}
                {activeTab === 'marketplace' && (
                  <MarketplaceView
                    entity={activeEntity}
                    agents={snapshot.agents}
                    listings={snapshot.listings}
                    session={session}
                    onRefresh={refresh}
                    onInspectInX402={handleInspectInX402}
                  />
                )}
                {activeTab === 'escrow' && (
                  <EscrowView
                    entity={activeEntity}
                    agents={snapshot.agents}
                    escrows={snapshot.escrows}
                    session={session}
                    onRefresh={refresh}
                  />
                )}
                {activeTab === 'payroll' && (
                  <PayrollView
                    entity={activeEntity}
                    schedules={snapshot.schedules}
                    session={session}
                    onRefresh={refresh}
                  />
                )}
                {activeTab === 'charter' && (
                  <CharterView
                    entity={activeEntity}
                    agents={snapshot.agents}
                    auditLog={snapshot.auditLog}
                    onRefresh={refresh}
                    onSelectEntity={(id) => setActiveEntityId(id)}
                  />
                )}
              </>
            )}
          </main>
        </div>
      </div>

      {/* Payment Login & Wallet Modal */}
      {activeEntity && (
        <WalletLoginModal
          open={walletModalOpen}
          onClose={() => setWalletModalOpen(false)}
          session={session}
          entity={activeEntity}
          onSelectSandbox={() =>
            setSession({
              mode: 'sandbox',
              address: null,
              chainId: 44005,
              tqdayBalance: null,
              tusd8Balance: null,
              connected: false,
            })
          }
          onConnectedLive={(nextSession) => setSession(nextSession)}
          onDepositCapital={handleDepositCapital}
        />
      )}
    </div>
  );
};

export default App;
