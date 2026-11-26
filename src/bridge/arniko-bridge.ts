import { EventEmitter } from 'events';

interface ScanResult {
  passed: boolean;
  findings: any[];
  taskId: string;
  reason?: string;
  maturityScore: number; // 0.0 - 1.0
}

/**
 * Pre-spend security verification gate.
 *
 * Fail-closed by default: a scan that cannot complete (ARNIKO offline, timeout,
 * non-2xx response, malformed body) refuses the spend. Silence is not consent —
 * an unavailable scanner must never be read as "no findings".
 *
 * Local development can opt into fail-open with ARNIKO_FAIL_OPEN=true. That is
 * refused when NODE_ENV=production so a misconfigured deployment cannot silently
 * disable the gate.
 */
export class ArnikoBridge extends EventEmitter {
  private baseUrl: string;
  private timeoutMs: number;

  constructor(baseUrl?: string) {
    super();
    this.baseUrl = baseUrl || process.env.ARNIKO_URL || 'http://localhost:3010';
    this.timeoutMs = parseInt(process.env.ARNIKO_TIMEOUT_MS || '5000', 10);
  }

  /** Fail-open is honoured only outside production. */
  private failOpenAllowed(): boolean {
    if (process.env.NODE_ENV === 'production') return false;
    return process.env.ARNIKO_FAIL_OPEN === 'true';
  }

  private unavailable(taskId: string, reason: string): ScanResult {
    const failOpen = this.failOpenAllowed();
    console.warn(
      `[ArnikoBridge] ${reason} — ${failOpen ? 'fail-open (dev opt-in)' : 'fail-closed: refusing spend'}`
    );
    return {
      passed: failOpen,
      findings: [],
      taskId,
      reason: failOpen ? `${reason} (fail-open dev mode)` : `${reason} — failing closed`,
      maturityScore: 0,
    };
  }

  async scanCode(code: string, taskId: string): Promise<ScanResult> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/arniko/scans`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: ['semgrep', 'trufflehog'],
          target: { type: 'codebase', identifier: taskId, metadata: { code } },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      return this.unavailable(
        taskId,
        `Scan request failed (Arniko unreachable): ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (!res.ok) {
      return this.unavailable(taskId, `Scan failed with status ${res.status}`);
    }

    let data: { findings?: Array<{ severity: string }> };
    try {
      data = (await res.json()) as { findings?: Array<{ severity: string }> };
    } catch (err) {
      return this.unavailable(
        taskId,
        `Scan response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const findings = Array.isArray(data.findings) ? data.findings : [];

    // Calculate maturity score based on findings density/severity
    let maturityScore = 1.0;
    if (findings.length > 0) {
      const penalty = findings.reduce((acc, f) => {
        if (f.severity === 'critical') return acc + 0.5;
        if (f.severity === 'high') return acc + 0.2;
        return acc + 0.05;
      }, 0);
      maturityScore = Math.max(0, 1.0 - penalty);
    }

    if (findings.some((f) => f.severity === 'critical')) {
      return { passed: false, reason: 'Critical security issue found', findings, taskId, maturityScore };
    }

    return { passed: true, findings, taskId, maturityScore };
  }
}

export const arnikoBridge = new ArnikoBridge();
