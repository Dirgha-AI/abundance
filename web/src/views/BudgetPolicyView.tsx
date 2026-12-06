import React, { useEffect, useState } from 'react';
import { Prohibit, ShieldCheck, ShieldWarning } from '@phosphor-icons/react';
import { toast } from 'sonner';
import { fetchSessionKeys, revokeSessionKey } from '../lib/api';
import { summarizeBudgetPolicy, type SessionKeyDisplayState } from '../lib/budget-policy';
import { formatTimeShort, formatTusd8, shortAddress } from '../lib/utils';
import type { AutonomousEntity, LedgerTransaction, SessionKeySummary } from '../types';
import { Button } from '../components/ui/primitives';

interface BudgetPolicyViewProps {
  entity: AutonomousEntity;
  ledger: LedgerTransaction[];
  /**
   * Session keys to display. When omitted the view loads them from
   * GET /api/bank/session-keys for `entity.id` (the bank snapshot does not
   * carry them); pass them explicitly in tests / server rendering.
   */
  sessionKeys?: SessionKeySummary[];
  /** Injectable clock for deterministic rendering and tests. */
  now?: Date;
  onNavigate?: (tab: 'charter') => void;
}

const SESSION_KEY_STATE_LABEL: Record<SessionKeyDisplayState, string> = {
  active: 'Active',
  expired: 'Expired',
  revoked: 'Revoked',
};

const SESSION_KEY_STATE_CLASS: Record<SessionKeyDisplayState, string> = {
  active: 'text-[#0F766E]',
  expired: 'text-[#B45309]',
  revoked: 'text-[#B91C1C]',
};

function formatExpiry(expiresAt: number): string {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return 'Unknown expiry';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export const BudgetPolicyView: React.FC<BudgetPolicyViewProps> = ({
  entity,
  ledger,
  sessionKeys: sessionKeysProp,
  now,
  onNavigate,
}) => {
  const [fetchedKeys, setFetchedKeys] = useState<SessionKeySummary[] | null>(null);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [revokedIds, setRevokedIds] = useState<string[]>([]);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const keysLoading = sessionKeysProp === undefined && fetchedKeys === null && !keysError;

  useEffect(() => {
    if (sessionKeysProp !== undefined) return;
    let cancelled = false;
    setFetchedKeys(null);
    setKeysError(null);
    fetchSessionKeys(entity.id)
      .then((keys) => {
        if (!cancelled) setFetchedKeys(keys);
      })
      .catch((err: Error) => {
        if (!cancelled) setKeysError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [entity.id, sessionKeysProp]);

  const baseKeys = sessionKeysProp ?? fetchedKeys ?? [];
  const sessionKeys = baseKeys.map((key) =>
    revokedIds.includes(key.id) ? { ...key, active: false } : key
  );

  const summary = summarizeBudgetPolicy(entity, ledger, sessionKeys, now ?? new Date());
  const { status } = summary;

  const statusLabel =
    status === 'no-policy'
      ? 'No policy configured · Fail-closed'
      : status === 'cap-exceeded'
        ? 'Daily cap exceeded'
        : 'Policy active';

  const bannerMessage =
    status === 'no-policy'
      ? `No budget policy configured for ${summary.legalName}. Fail-closed: autonomous spend is blocked until a positive daily cap and per-transaction cap are set. A missing policy is never treated as unlimited spend.`
      : status === 'cap-exceeded'
        ? `Daily cap exceeded for ${summary.legalName}: ${formatTusd8(summary.spentTodayMicro)} tUSD8 spent today against a ${formatTusd8(summary.dailyCapMicro)} tUSD8 daily cap, leaving 0.00 tUSD8. Further autonomous spend is blocked until the UTC day resets or the cap is raised in Entity & Charter.`
        : `A budget policy is active for ${summary.legalName}: ${formatTusd8(summary.spentTodayMicro)} of ${formatTusd8(summary.dailyCapMicro)} tUSD8 spent today, leaving ${formatTusd8(summary.remainingMicro)} tUSD8 before the daily cap blocks further autonomous spend.`;

  const handleRevoke = async (key: SessionKeySummary) => {
    setRevokingId(key.id);
    try {
      const res = await revokeSessionKey(key.id);
      if (!res.revoked) throw new Error(`Session key ${key.id} could not be revoked`);
      setRevokedIds((prev) => (prev.includes(key.id) ? prev : [...prev, key.id]));
      toast.success(`Session key ${key.id} revoked`);
      // Keep the row visible as "Revoked" via the overlay above: the list
      // endpoint only returns active keys, so refetching would silently
      // drop the just-revoked key instead of showing its new state.
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-[#0D1117]">Budget Policy</h1>
          <p className="mt-1 text-sm text-[#59636E]">
            The spend authority for {entity.legalName}: daily and per-transaction caps, today&apos;s
            remaining headroom, and the scoped session keys that may spend under it.
          </p>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${
            status === 'no-policy' || status === 'cap-exceeded'
              ? 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
              : 'border-[#E4E6EB] bg-white text-[#0F766E]'
          }`}
        >
          {status === 'active' ? (
            <ShieldCheck size={14} weight="fill" />
          ) : (
            <ShieldWarning size={14} weight="fill" />
          )}
          {statusLabel}
        </span>
      </div>

      {/* Policy state banner — fail-closed states are stated, never implied */}
      <section
        role={status === 'active' ? undefined : 'alert'}
        data-testid={`budget-policy-${status}`}
        className={`rounded-xl border p-5 ${
          status === 'active'
            ? 'border-[#E4E6EB] bg-white'
            : 'border-[#FECACA] bg-[#FEF2F2]'
        }`}
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3">
            {status === 'active' ? (
              <ShieldCheck size={22} weight="duotone" className="mt-0.5 shrink-0 text-[#0F766E]" />
            ) : (
              <Prohibit size={22} weight="fill" className="mt-0.5 shrink-0 text-[#B91C1C]" />
            )}
            <div>
              <h2 className="text-base font-semibold text-[#0D1117]">{statusLabel}</h2>
              <p className="mt-0.5 text-sm text-[#59636E]">{bannerMessage}</p>
              {summary.killSwitchActive && (
                <p className="mt-1 text-sm font-medium text-[#B91C1C]">
                  Emergency Kill Switch is engaged — all outbound autonomous payments are blocked
                  regardless of this policy.
                </p>
              )}
            </div>
          </div>
          {status === 'no-policy' && onNavigate && (
            <Button variant="secondary" size="sm" className="shrink-0" onClick={() => onNavigate('charter')}>
              Configure caps in Entity &amp; Charter
            </Button>
          )}
        </div>
      </section>

      {/* Active policy + spend ledger summary */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-[#E4E6EB] bg-white p-5">
          <div className="border-b border-[#E4E6EB] pb-3.5">
            <h2 className="text-sm font-semibold text-[#0D1117]">Active Policy</h2>
            <p className="mt-0.5 text-xs text-[#59636E]">
              Evaluated synchronously before every machine-to-machine settlement.
            </p>
          </div>
          <dl className="mt-3 divide-y divide-[#F3F4F6] text-sm">
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Daily cap</dt>
              <dd className="font-mono text-sm font-semibold text-[#0D1117] tabular-nums">
                {summary.hasPolicy ? `${formatTusd8(summary.dailyCapMicro)} tUSD8` : 'Not configured'}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Per-transaction cap</dt>
              <dd className="font-mono text-sm font-semibold text-[#0D1117] tabular-nums">
                {summary.hasPolicy ? `${formatTusd8(summary.perTxCapMicro)} tUSD8` : 'Not configured'}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Spent today</dt>
              <dd className="font-mono text-sm font-medium text-[#0D1117] tabular-nums">
                {formatTusd8(summary.spentTodayMicro)} tUSD8
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Remaining today</dt>
              <dd
                className={`font-mono text-sm font-semibold tabular-nums ${
                  status === 'active' ? 'text-[#0F766E]' : 'text-[#B91C1C]'
                }`}
              >
                {summary.hasPolicy ? `${formatTusd8(summary.remainingMicro)} tUSD8` : '— tUSD8'}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Kill Switch</dt>
              <dd
                className={`text-xs font-semibold ${
                  summary.killSwitchActive ? 'text-[#B91C1C]' : 'text-[#0F766E]'
                }`}
              >
                {summary.killSwitchActive ? 'ENGAGED · FROZEN' : 'ARMED · STANDBY'}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Payee allowlist</dt>
              <dd className="text-xs font-medium text-[#0D1117]">
                {summary.enforceAllowlist
                  ? `Strict mode · ${summary.allowlistedPayeeCount} pre-approved addresses`
                  : 'Open (allowlisted or previously settled payees)'}
              </dd>
            </div>
          </dl>
        </section>

        <section className="rounded-xl border border-[#E4E6EB] bg-white p-5">
          <div className="border-b border-[#E4E6EB] pb-3.5">
            <h2 className="text-sm font-semibold text-[#0D1117]">Spend Ledger Summary</h2>
            <p className="mt-0.5 text-xs text-[#59636E]">
              Today (UTC) against the daily cap. Headline spend is the entity policy counter;
              ledger totals are derived from today&apos;s settled outbound and escrow-lock entries.
            </p>
          </div>
          <div className="mt-4">
            <div className="flex items-center justify-between text-xs text-[#59636E]">
              <span>Today&apos;s spend vs daily cap</span>
              <span className="font-mono tabular-nums">
                {summary.hasPolicy ? `${Math.round(summary.dailyPct)}%` : 'No cap'}
              </span>
            </div>
            <p className="mt-1 font-mono text-base font-semibold text-[#0D1117] tabular-nums">
              {formatTusd8(summary.spentTodayMicro)}{' '}
              <span className="text-xs font-normal text-[#59636E]">
                / {summary.hasPolicy ? `${formatTusd8(summary.dailyCapMicro)} tUSD8` : 'not configured'}
              </span>
            </p>
            <div
              role="progressbar"
              aria-label="Today's spend against the daily cap"
              aria-valuenow={Math.round(summary.dailyBarPct)}
              aria-valuemin={0}
              aria-valuemax={100}
              className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#F3F4F6]"
            >
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  status === 'active' ? 'bg-[#1F40FF]' : 'bg-[#B91C1C]'
                }`}
                style={{ width: `${summary.dailyBarPct}%` }}
              />
            </div>
            <p className="mt-2 text-xs text-[#59636E]">
              {summary.hasPolicy
                ? `${formatTusd8(summary.remainingMicro)} tUSD8 remaining today`
                : 'No daily cap is configured, so there is no remaining headroom to spend against.'}
            </p>
          </div>
          <dl className="mt-3 divide-y divide-[#F3F4F6] text-sm">
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Settled spend today (ledger)</dt>
              <dd className="font-mono text-sm font-medium text-[#0D1117] tabular-nums">
                {formatTusd8(summary.ledger.settledSpendTodayMicro)} tUSD8
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Settled transactions today</dt>
              <dd className="font-mono text-sm font-medium text-[#0D1117] tabular-nums">
                {summary.ledger.settledTodayCount}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Blocked attempts today</dt>
              <dd
                className={`font-mono text-sm font-medium tabular-nums ${
                  summary.ledger.blockedTodayCount > 0 ? 'text-[#B91C1C]' : 'text-[#0D1117]'
                }`}
              >
                {summary.ledger.blockedTodayCount}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Transactions today</dt>
              <dd className="font-mono text-sm font-medium text-[#0D1117] tabular-nums">
                {summary.ledger.todayCount}
              </dd>
            </div>
          </dl>
          {summary.ledger.recentToday.length > 0 && (
            <ul className="mt-3 space-y-1.5 border-t border-[#F3F4F6] pt-3 text-xs">
              {summary.ledger.recentToday.map((tx) => {
                const isInbound = tx.direction === 'inbound' || tx.direction === 'refund';
                const isBlocked = tx.status === 'blocked';
                return (
                  <li key={tx.id} className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-[#59636E]">
                      <span className="font-medium text-[#0D1117]">{tx.description}</span> ·{' '}
                      {formatTimeShort(tx.timestamp)}
                    </span>
                    <span
                      className={`shrink-0 font-mono font-medium tabular-nums ${
                        isBlocked
                          ? 'text-[#B91C1C] line-through'
                          : isInbound
                            ? 'text-[#0F766E]'
                            : 'text-[#0D1117]'
                      }`}
                    >
                      {isInbound ? '+' : '-'}
                      {formatTusd8(tx.amountMicro)} tUSD8
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {/* Session keys */}
      <section className="rounded-xl border border-[#E4E6EB] bg-white">
        <div className="border-b border-[#E4E6EB] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[#0D1117]">Session Keys</h2>
          <p className="text-xs text-[#59636E]">
            Scoped ERC-4337 signing keys. {summary.activeSessionKeyCount} active of{' '}
            {summary.sessionKeys.length} shown — expired and revoked keys cannot spend.
          </p>
        </div>
        {keysLoading ? (
          <p className="px-5 py-8 text-center text-sm text-[#59636E]">Loading session keys…</p>
        ) : keysError ? (
          <p role="alert" className="px-5 py-8 text-center text-sm text-[#B91C1C]">
            Session keys unavailable ({keysError}). Treat scoped agent spend as blocked until the
            keys can be verified.
          </p>
        ) : summary.sessionKeys.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-[#59636E]">
            No session keys issued for this entity. Without an active session key, scoped agent
            spend cannot be authorised.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#E4E6EB] bg-[#FAFAFB] text-xs font-medium uppercase tracking-wider text-[#59636E]">
                  <th className="px-5 py-3">Session Key</th>
                  <th className="px-5 py-3">Signer</th>
                  <th className="px-5 py-3 text-right">Per-tx cap</th>
                  <th className="px-5 py-3 text-right">Daily spent / limit</th>
                  <th className="px-5 py-3">Expiry</th>
                  <th className="px-5 py-3">Revocation state</th>
                  <th className="px-5 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E6EB]">
                {summary.sessionKeys.map(({ key, state }) => (
                  <tr key={key.id} className="hover:bg-[#FAFAFB]">
                    <td className="px-5 py-3.5">
                      <p className="font-medium text-[#0D1117]">{key.agentId}</p>
                      <p className="font-mono text-xs text-[#59636E]">
                        {key.id} · {key.role}
                      </p>
                    </td>
                    <td className="px-5 py-3.5 font-mono text-xs text-[#0D1117]">
                      {shortAddress(key.sessionSigner, 6, 4)}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-right font-mono text-xs text-[#0D1117] tabular-nums">
                      {formatTusd8(key.maxPerTxMicro)} tUSD8
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-right font-mono text-xs text-[#0D1117] tabular-nums">
                      {formatTusd8(key.dailySpentMicro)} / {formatTusd8(key.dailyLimitMicro)} tUSD8
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-xs text-[#59636E]">
                      {formatExpiry(key.expiresAt)}
                    </td>
                    <td
                      className={`whitespace-nowrap px-5 py-3.5 text-xs font-semibold ${SESSION_KEY_STATE_CLASS[state]}`}
                    >
                      {SESSION_KEY_STATE_LABEL[state]}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-right">
                      {state === 'active' ? (
                        <Button
                          variant="dangerOutline"
                          size="sm"
                          disabled={revokingId === key.id}
                          onClick={() => void handleRevoke(key)}
                        >
                          {revokingId === key.id ? 'Revoking…' : 'Revoke'}
                        </Button>
                      ) : (
                        <span className="text-xs text-[#59636E]">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
