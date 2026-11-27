import React, { useEffect, useMemo, useState } from 'react';
import {
  Buildings,
  DownloadSimple,
  Plus,
  Prohibit,
  ShieldCheck,
  ShieldWarning,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import { incorporateEntity, updateEntityPolicy } from '../lib/api';
import { formatTimeShort, formatTusd8, shortAddress, TUSD8_UNIT } from '../lib/utils';
import type { AgentPassport, AuditEvent, AutonomousEntity } from '../types';
import { Button, Dialog, Input, Switch } from '../components/ui/primitives';

interface CharterViewProps {
  entity: AutonomousEntity;
  agents: AgentPassport[];
  auditLog: AuditEvent[];
  onRefresh: () => Promise<void>;
  onSelectEntity: (entityId: string) => void;
}

export const CharterView: React.FC<CharterViewProps> = ({
  entity,
  agents,
  auditLog,
  onRefresh,
  onSelectEntity,
}) => {
  const managerAgent = agents.find((a) => a.agentId === entity.managerAgentId);
  const entityAudit = useMemo(
    () => auditLog.filter((e) => e.entityId === entity.id),
    [auditLog, entity.id]
  );

  const [perTxInput, setPerTxInput] = useState(String(entity.perTxLimitMicro / TUSD8_UNIT));
  const [dailyInput, setDailyInput] = useState(String(entity.dailySpendLimitMicro / TUSD8_UNIT));
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [togglingKill, setTogglingKill] = useState(false);

  // Incorporate Entity Modal state
  const [incOpen, setIncOpen] = useState(false);
  const [legalName, setLegalName] = useState('');
  const [sponsoringMember, setSponsoringMember] = useState('');
  const [windDownBeneficiary, setWindDownBeneficiary] = useState(
    '0x71C7656EC7ab88b098defB751B7401B5f6d8976F'
  );
  const [managerAgentName, setManagerAgentName] = useState('');
  const [initialCapital, setInitialCapital] = useState('15000');
  const [incPerTx, setIncPerTx] = useState('750');
  const [incDaily, setIncDaily] = useState('3000');
  const [incorporating, setIncorporating] = useState(false);

  useEffect(() => {
    setPerTxInput(String(entity.perTxLimitMicro / TUSD8_UNIT));
    setDailyInput(String(entity.dailySpendLimitMicro / TUSD8_UNIT));
  }, [entity.id, entity.perTxLimitMicro, entity.dailySpendLimitMicro]);

  const handleToggleKillSwitch = async (next: boolean) => {
    setTogglingKill(true);
    try {
      await updateEntityPolicy(entity.id, { killSwitchActive: next });
      toast[next ? 'error' : 'success'](
        next
          ? 'Emergency Kill Switch ENGAGED — all autonomous outbound payments frozen'
          : 'Emergency Kill Switch disarmed — autonomous payments resumed'
      );
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setTogglingKill(false);
    }
  };

  const handleToggleAllowlist = async (next: boolean) => {
    try {
      await updateEntityPolicy(entity.id, { enforceAllowlist: next });
      toast.success(
        next ? 'Strict payee allowlist enforced' : 'Allowlist relaxed (allowlisted or previously settled payees)'
      );
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const handleSaveCaps = async (e: React.FormEvent) => {
    e.preventDefault();
    const perTx = Number(perTxInput);
    const daily = Number(dailyInput);
    if (!Number.isFinite(perTx) || perTx <= 0 || !Number.isFinite(daily) || daily <= 0) {
      toast.error('Spend caps must be positive tUSD8 values');
      return;
    }
    setSavingPolicy(true);
    try {
      await updateEntityPolicy(entity.id, {
        perTxLimitTusd8: perTx,
        dailySpendLimitTusd8: daily,
      });
      toast.success('Treasury spend guardrails updated');
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleIncorporate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!legalName.trim() || !sponsoringMember.trim() || !managerAgentName.trim()) {
      toast.error('Legal name, sponsoring member, and manager agent name are required');
      return;
    }
    setIncorporating(true);
    try {
      const res = await incorporateEntity({
        legalName: legalName.trim(),
        sponsoringMember: sponsoringMember.trim(),
        windDownBeneficiary: windDownBeneficiary.trim(),
        managerAgentName: managerAgentName.trim(),
        initialCapitalTusd8: Number(initialCapital) || 10000,
        perTxLimitTusd8: Number(incPerTx) || 1000,
        dailySpendLimitTusd8: Number(incDaily) || 3000,
      });
      toast.success(`Incorporated ${res.entity.legalName} (${res.entity.charterId})`);
      setLegalName('');
      setSponsoringMember('');
      setManagerAgentName('');
      setIncOpen(false);
      await onRefresh();
      onSelectEntity(res.entity.id);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setIncorporating(false);
    }
  };

  const handleExportAudit = () => {
    const payload = JSON.stringify(
      {
        charter: {
          legalName: entity.legalName,
          charterId: entity.charterId,
          jurisdiction: entity.jurisdiction,
          sponsoringMember: entity.sponsoringMember,
          windDownBeneficiary: entity.windDownBeneficiary,
        },
        exportedAt: new Date().toISOString(),
        events: entityAudit,
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${entity.charterId.toLowerCase()}-audit-log.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('Compliance audit log exported');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-[#0D1117]">
            Zero-Human Entity Charter &amp; Treasury Controls
          </h1>
          <p className="mt-1 text-sm text-[#59636E]">
            Delaware Artificial Intelligence Company (AIC) sandbox wrapper: sponsoring member oversight, algorithmic spend guardrails, and instant Kill Switch.
          </p>
        </div>
        <Button variant="primary" onClick={() => setIncOpen(true)}>
          <Plus size={15} weight="bold" />
          Incorporate AI Entity
        </Button>
      </div>

      {/* Emergency Kill Switch Card */}
      <section
        className={`rounded-xl border p-5 ${
          entity.killSwitchActive
            ? 'border-[#FECACA] bg-[#FEF2F2]'
            : 'border-[#E4E6EB] bg-white'
        }`}
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            {entity.killSwitchActive ? (
              <ShieldWarning size={22} weight="fill" className="mt-0.5 shrink-0 text-[#B91C1C]" />
            ) : (
              <ShieldCheck size={22} weight="duotone" className="mt-0.5 shrink-0 text-[#0F766E]" />
            )}
            <div>
              <h2 className="text-base font-semibold text-[#0D1117]">
                Emergency Kill Switch{' '}
                <span
                  className={`ml-1 font-mono text-xs font-semibold ${
                    entity.killSwitchActive ? 'text-[#B91C1C]' : 'text-[#0F766E]'
                  }`}
                >
                  ({entity.killSwitchActive ? 'ENGAGED · FROZEN' : 'ARMED · STANDBY'})
                </span>
              </h2>
              <p className="mt-0.5 text-sm text-[#59636E]">
                Immediately halts every outbound x402 payment, escrow lock, and automated payroll run for {entity.legalName}. Test it live in the x402 Payment Workflow tab.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <Switch
              checked={entity.killSwitchActive}
              onCheckedChange={handleToggleKillSwitch}
              disabled={togglingKill}
              danger
              ariaLabel="Toggle Emergency Kill Switch"
            />
          </div>
        </div>
      </section>

      {/* Two-Column Charter Metadata + Spend Guardrails */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Delaware AIC Charter Profile */}
        <section className="rounded-xl border border-[#E4E6EB] bg-white p-5">
          <div className="flex items-center gap-2 border-b border-[#E4E6EB] pb-3.5">
            <Buildings size={18} weight="duotone" className="text-[#1F40FF]" />
            <h2 className="text-sm font-semibold text-[#0D1117]">
              Delaware AIC Regulatory Sandbox Charter
            </h2>
          </div>
          <dl className="mt-3 divide-y divide-[#F3F4F6] text-sm">
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Legal Name</dt>
              <dd className="font-medium text-[#0D1117]">{entity.legalName}</dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Charter ID</dt>
              <dd className="font-mono text-xs font-medium text-[#0D1117]">{entity.charterId}</dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Sponsoring Member</dt>
              <dd className="text-right text-xs font-medium text-[#0D1117]">
                {entity.sponsoringMember}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Autonomous Manager</dt>
              <dd className="text-right text-xs text-[#0D1117]">
                {managerAgent
                  ? `${managerAgent.name} (${managerAgent.erc8004TokenId})`
                  : entity.managerAgentId}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Wind-Down Beneficiary</dt>
              <dd className="font-mono text-xs text-[#0D1117]">
                {shortAddress(entity.windDownBeneficiary, 10, 6)}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-[#59636E]">Capitalization</dt>
              <dd className="font-mono text-sm font-semibold text-[#0F766E] tabular-nums">
                {formatTusd8(entity.tusd8BalanceMicro)} tUSD8
              </dd>
            </div>
          </dl>
        </section>

        {/* Algorithmic Spend Guardrails */}
        <section className="rounded-xl border border-[#E4E6EB] bg-white p-5">
          <div className="border-b border-[#E4E6EB] pb-3.5">
            <h2 className="text-sm font-semibold text-[#0D1117]">
              Autonomous Treasury Spend Rules
            </h2>
            <p className="mt-0.5 text-xs text-[#59636E]">
              Evaluated synchronously before every machine-to-machine settlement.
            </p>
          </div>
          <form onSubmit={handleSaveCaps} className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                  Per-Transaction Cap (tUSD8)
                </label>
                <Input
                  type="number"
                  min="1"
                  step="0.01"
                  value={perTxInput}
                  onChange={(e) => setPerTxInput(e.target.value)}
                  className="font-mono tabular-nums"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                  Daily Spend Limit (tUSD8)
                </label>
                <Input
                  type="number"
                  min="1"
                  step="0.01"
                  value={dailyInput}
                  onChange={(e) => setDailyInput(e.target.value)}
                  className="font-mono tabular-nums"
                />
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-[#E4E6EB] pt-4">
              <div>
                <p className="text-sm font-medium text-[#0D1117]">Strict Payee Allowlist</p>
                <p className="text-xs text-[#59636E]">
                  Restrict outbound x402 settlements to {entity.allowlistedPayees.length} pre-approved addresses.
                </p>
              </div>
              <Switch
                checked={entity.enforceAllowlist}
                onCheckedChange={handleToggleAllowlist}
                ariaLabel="Toggle strict payee allowlist"
              />
            </div>

            <div className="flex justify-end border-t border-[#E4E6EB] pt-4">
              <Button type="submit" variant="secondary" disabled={savingPolicy}>
                {savingPolicy ? 'Saving...' : 'Update Spend Guardrails'}
              </Button>
            </div>
          </form>
        </section>
      </div>

      {/* Immutable Compliance Audit Log */}
      <section className="rounded-xl border border-[#E4E6EB] bg-white">
        <div className="flex items-center justify-between border-b border-[#E4E6EB] px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-[#0D1117]">
              Immutable Regulatory Audit Log
            </h2>
            <p className="text-xs text-[#59636E]">
              Tamper-evident record of incorporations, policy transitions, and blocked attempts.
            </p>
          </div>
          <Button variant="secondary" size="sm" onClick={handleExportAudit}>
            <DownloadSimple size={14} />
            Export JSON
          </Button>
        </div>

        <div className="divide-y divide-[#E4E6EB]">
          {entityAudit.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-[#59636E]">
              No audit events recorded yet.
            </p>
          ) : (
            entityAudit.slice(0, 20).map((evt) => (
              <div
                key={evt.id}
                className="flex flex-col gap-1 px-5 py-3.5 text-sm sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-2.5">
                  {evt.outcome === 'blocked' ? (
                    <Prohibit size={16} className="mt-0.5 shrink-0 text-[#B91C1C]" />
                  ) : (
                    <ShieldCheck size={16} className="mt-0.5 shrink-0 text-[#0F766E]" />
                  )}
                  <div>
                    <p className="text-xs font-medium text-[#0D1117]">
                      <span className="font-mono">{evt.action}</span>
                      <span className="mx-1.5 text-[#D0D7DE]">·</span>
                      <span className="text-[#59636E]">{evt.actor}</span>
                    </p>
                    <p className="mt-0.5 text-xs text-[#59636E]">{evt.detail}</p>
                  </div>
                </div>
                <span className="shrink-0 font-mono text-xs text-[#59636E]">
                  {formatTimeShort(evt.timestamp)}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Incorporate New Zero-Human AI Entity Dialog */}
      <Dialog
        open={incOpen}
        onClose={() => setIncOpen(false)}
        title="Incorporate Zero-Human AI Entity (Delaware AIC)"
        description="Provision a dedicated autonomous treasury account, ERC-8004 manager passport, and Kill Switch wrapper."
      >
        <form onSubmit={handleIncorporate} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              AI Company Legal Name
            </label>
            <Input
              required
              value={legalName}
              onChange={(e) => setLegalName(e.target.value)}
              placeholder="e.g. Borealis Autonomous Logistics AIC"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Single Sponsoring Member
              </label>
              <Input
                required
                value={sponsoringMember}
                onChange={(e) => setSponsoringMember(e.target.value)}
                placeholder="e.g. Borealis Holdings LLC"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Autonomous Manager Agent
              </label>
              <Input
                required
                value={managerAgentName}
                onChange={(e) => setManagerAgentName(e.target.value)}
                placeholder="e.g. Borealis Fleet CFO Agent"
              />
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Wind-Down Beneficiary Address
            </label>
            <Input
              required
              value={windDownBeneficiary}
              onChange={(e) => setWindDownBeneficiary(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Initial Capital (tUSD8)
              </label>
              <Input
                type="number"
                min="100"
                required
                value={initialCapital}
                onChange={(e) => setInitialCapital(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Per-Tx Cap (tUSD8)
              </label>
              <Input
                type="number"
                min="1"
                required
                value={incPerTx}
                onChange={(e) => setIncPerTx(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Daily Cap (tUSD8)
              </label>
              <Input
                type="number"
                min="1"
                required
                value={incDaily}
                onChange={(e) => setIncDaily(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 border-t border-[#E4E6EB] pt-4">
            <Button variant="secondary" onClick={() => setIncOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={incorporating}>
              {incorporating ? 'Incorporating...' : 'Issue Charter & Open Account'}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};
