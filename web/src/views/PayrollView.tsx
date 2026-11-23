import React, { useMemo, useState } from 'react';
import {
  CalendarCheck,
  CheckCircle,
  Play,
  Plus,
  Prohibit,
} from '@phosphor-icons/react';
import { toast } from 'sonner';
import {
  createRecurringSchedule,
  runPayrollCycle,
  toggleRecurringSchedule,
} from '../lib/api';
import { formatTimeShort, formatTusd8, shortAddress } from '../lib/utils';
import type {
  AutonomousEntity,
  LedgerTransaction,
  RecurringSchedule,
  WalletSession,
} from '../types';
import { Button, Dialog, Input, Select, Switch } from '../components/ui/primitives';

interface PayrollViewProps {
  entity: AutonomousEntity;
  schedules: RecurringSchedule[];
  session: WalletSession;
  onRefresh: () => Promise<void>;
}

export const PayrollView: React.FC<PayrollViewProps> = ({
  entity,
  schedules,
  session,
  onRefresh,
}) => {
  const entitySchedules = useMemo(
    () => schedules.filter((s) => s.entityId === entity.id),
    [schedules, entity.id]
  );

  const activeMonthlyTotalMicro = useMemo(
    () =>
      entitySchedules
        .filter((s) => s.active)
        .reduce((sum, s) => {
          const mult = s.cadence === 'daily' ? 30 : s.cadence === 'weekly' ? 4 : 1;
          return sum + s.amountMicro * mult;
        }, 0),
    [entitySchedules]
  );

  const [runningCycle, setRunningCycle] = useState(false);
  const [lastRun, setLastRun] = useState<{
    executed: LedgerTransaction[];
    blocked: LedgerTransaction[];
  } | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const [payeeName, setPayeeName] = useState('');
  const [payeeAddress, setPayeeAddress] = useState('0x90F79bf6EB2c4f870365E785982E1f101E93b906');
  const [category, setCategory] = useState<'payroll' | 'vendor_sub'>('vendor_sub');
  const [amountTusd8, setAmountTusd8] = useState('85');
  const [cadence, setCadence] = useState<'daily' | 'weekly' | 'monthly'>('weekly');
  const [saving, setSaving] = useState(false);

  const handleToggle = async (schedule: RecurringSchedule, nextActive: boolean) => {
    try {
      await toggleRecurringSchedule(schedule.id, nextActive);
      toast.success(`${schedule.payeeName} ${nextActive ? 'resumed' : 'paused'}`);
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const handleRunCycle = async () => {
    setRunningCycle(true);
    try {
      const result = await runPayrollCycle(entity.id, session.mode);
      setLastRun(result);
      if (result.blocked.length > 0 && result.executed.length === 0) {
        toast.error(
          `Billing cycle blocked: ${result.blocked.length} payout(s) rejected by entity policy`
        );
      } else if (result.blocked.length > 0) {
        toast.warning(
          `Cycle partial: ${result.executed.length} settled, ${result.blocked.length} blocked`
        );
      } else if (result.executed.length === 0) {
        toast.info('No active recurring schedules to dispatch');
      } else {
        const sum = result.executed.reduce((s, t) => s + t.amountMicro, 0);
        toast.success(
          `Dispatched ${result.executed.length} payouts totaling ${formatTusd8(sum)} tUSD8`
        );
      }
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setRunningCycle(false);
    }
  };

  const handleAddSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    const numeric = Number(amountTusd8);
    if (!payeeName.trim() || !Number.isFinite(numeric) || numeric <= 0) {
      toast.error('Enter a payee name and positive tUSD8 amount');
      return;
    }
    setSaving(true);
    try {
      await createRecurringSchedule({
        entityId: entity.id,
        payeeName: payeeName.trim(),
        payeeAddress: payeeAddress.trim(),
        category,
        amountTusd8: numeric,
        cadence,
      });
      toast.success(`Scheduled ${payeeName.trim()} (${numeric.toFixed(2)} tUSD8 / ${cadence})`);
      setPayeeName('');
      setAmountTusd8('85');
      setAddOpen(false);
      await onRefresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-[#0D1117]">
            Autonomous Payroll &amp; Vendor Subscriptions
          </h1>
          <p className="mt-1 text-sm text-[#59636E]">
            Recurring tUSD8 disbursements for fleet workers, GPU infrastructure leases, and sensor APIs — enforced by charter policy.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => setAddOpen(true)}>
            <Plus size={15} weight="bold" />
            Add Schedule
          </Button>
          <Button variant="primary" onClick={handleRunCycle} disabled={runningCycle}>
            <Play size={15} weight="fill" />
            {runningCycle ? 'Dispatching...' : 'Run Billing Cycle'}
          </Button>
        </div>
      </div>

      {/* Summary Strip */}
      <section className="grid grid-cols-1 divide-y divide-[#E4E6EB] rounded-xl border border-[#E4E6EB] bg-white sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className="px-5 py-4">
          <p className="text-xs text-[#59636E]">Active Schedules</p>
          <p className="mt-1 font-mono text-xl font-semibold text-[#0D1117] tabular-nums">
            {entitySchedules.filter((s) => s.active).length}{' '}
            <span className="text-xs font-normal text-[#59636E]">
              / {entitySchedules.length} total
            </span>
          </p>
        </div>
        <div className="px-5 py-4">
          <p className="text-xs text-[#59636E]">Projected Monthly Burn</p>
          <p className="mt-1 font-mono text-xl font-semibold text-[#0D1117] tabular-nums">
            {formatTusd8(activeMonthlyTotalMicro)}{' '}
            <span className="text-xs font-normal text-[#59636E]">tUSD8 / mo</span>
          </p>
        </div>
        <div className="px-5 py-4">
          <p className="text-xs text-[#59636E]">Available Treasury Balance</p>
          <p className="mt-1 font-mono text-xl font-semibold text-[#0F766E] tabular-nums">
            {formatTusd8(entity.tusd8BalanceMicro)}{' '}
            <span className="text-xs font-normal text-[#59636E]">tUSD8</span>
          </p>
        </div>
      </section>

      {/* Last Cycle Outcome Banner */}
      {lastRun && (
        <section className="rounded-xl border border-[#E4E6EB] bg-white px-5 py-4 text-sm">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <span className="font-semibold text-[#0D1117]">Latest Cycle Execution:</span>
            <span className="inline-flex items-center gap-1.5 text-[#0F766E]">
              <CheckCircle size={15} weight="fill" />
              {lastRun.executed.length} settled
            </span>
            {lastRun.blocked.length > 0 && (
              <span className="inline-flex items-center gap-1.5 text-[#B91C1C]">
                <Prohibit size={15} weight="fill" />
                {lastRun.blocked.length} blocked by policy
              </span>
            )}
          </div>
        </section>
      )}

      {/* Schedules Table */}
      <div className="overflow-x-auto rounded-xl border border-[#E4E6EB] bg-white">
        <table className="w-full min-w-[700px] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-[#E4E6EB] bg-[#FAFAFB] text-xs font-medium uppercase tracking-wider text-[#59636E]">
              <th className="px-5 py-3">Payee</th>
              <th className="px-5 py-3">Type · Cadence</th>
              <th className="px-5 py-3 text-right">Amount</th>
              <th className="px-5 py-3 text-right">Cumulative Paid</th>
              <th className="px-5 py-3">Last Run</th>
              <th className="px-5 py-3 text-right">Active</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E4E6EB]">
            {entitySchedules.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-5 py-8 text-center text-sm text-[#59636E]">
                  No recurring payroll or vendor subscriptions configured for {entity.legalName}.
                </td>
              </tr>
            ) : (
              entitySchedules.map((sch) => (
                <tr key={sch.id} className="hover:bg-[#FAFAFB]">
                  <td className="px-5 py-3.5">
                    <div className="flex items-center gap-2.5">
                      <CalendarCheck size={17} weight="duotone" className="shrink-0 text-[#1F40FF]" />
                      <div>
                        <p className="font-medium text-[#0D1117]">{sch.payeeName}</p>
                        <p className="font-mono text-xs text-[#59636E]">
                          {shortAddress(sch.payeeAddress, 8, 6)}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="px-5 py-3.5 text-xs text-[#59636E]">
                    <span>{sch.category === 'payroll' ? 'Agent Payroll' : 'Vendor Subscription'}</span>
                    <span className="mx-1.5 text-[#D0D7DE]">·</span>
                    <span className="capitalize text-[#0D1117]">{sch.cadence}</span>
                  </td>
                  <td className="px-5 py-3.5 text-right font-mono font-semibold text-[#0D1117] tabular-nums">
                    {formatTusd8(sch.amountMicro)} tUSD8
                  </td>
                  <td className="px-5 py-3.5 text-right font-mono text-xs text-[#59636E] tabular-nums">
                    {formatTusd8(sch.totalPaidMicro)} ({sch.runCount} runs)
                  </td>
                  <td className="px-5 py-3.5 text-xs text-[#59636E]">
                    {sch.lastRunAt ? formatTimeShort(sch.lastRunAt) : 'Scheduled'}
                  </td>
                  <td className="px-5 py-3.5 text-right">
                    <div className="inline-flex justify-end">
                      <Switch
                        checked={sch.active}
                        onCheckedChange={(val) => handleToggle(sch, val)}
                        ariaLabel={`Toggle ${sch.payeeName}`}
                      />
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Add Recurring Schedule Dialog */}
      <Dialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Recurring Payout or Subscription"
        description="Automate recurring tUSD8 disbursements subject to entity daily limits and Kill Switch controls."
      >
        <form onSubmit={handleAddSchedule} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">Payee Name</label>
            <Input
              required
              value={payeeName}
              onChange={(e) => setPayeeName(e.target.value)}
              placeholder="e.g. Sub-Agent Route Planner or Cloud Telemetry API"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
              Payee EVM Address
            </label>
            <Input
              required
              value={payeeAddress}
              onChange={(e) => setPayeeAddress(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">Category</label>
              <Select
                value={category}
                onChange={(e) => setCategory(e.target.value as 'payroll' | 'vendor_sub')}
              >
                <option value="payroll">Agent Payroll</option>
                <option value="vendor_sub">Vendor Subscription</option>
              </Select>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">
                Amount (tUSD8)
              </label>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={amountTusd8}
                onChange={(e) => setAmountTusd8(e.target.value)}
                className="font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#59636E]">Cadence</label>
              <Select
                value={cadence}
                onChange={(e) => setCadence(e.target.value as 'daily' | 'weekly' | 'monthly')}
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </Select>
            </div>
          </div>
          <div className="flex justify-end gap-2 border-t border-[#E4E6EB] pt-4">
            <Button variant="secondary" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Saving...' : 'Create Schedule'}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};
