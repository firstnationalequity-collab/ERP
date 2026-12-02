import { createHash } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import type { FbrConnector, FbrMode } from '@albert/shared';

export interface FbrPayload {
  reference: string;
  seller: { ntn: string; strn: string };
  buyer: { ntn: string | null; strn: string | null; cnic: string | null };
  totals: { net: string; tax: string; gross: string };
  pral: Record<string, unknown>;
}

export class FbrSubmissionError extends Error {
  constructor(message: string, readonly disposition: 'retry' | 'rejected' | 'unknown', readonly raw?: unknown) {
    super(message);
    this.name = 'FbrSubmissionError';
  }
}

export interface FbrClient {
  readonly connector: FbrConnector;
  submitInvoice(payload: FbrPayload): Promise<{ fbrInvoiceNo: string; raw: unknown }>;
}

export class MockFbrClient implements FbrClient {
  readonly connector = 'MOCK';
  private failure: FbrSubmissionError | undefined;

  failNext(error = new FbrSubmissionError('Mock FBR temporarily unavailable', 'retry')): void {
    this.failure = error;
  }

  async submitInvoice(payload: FbrPayload) {
    if (this.failure) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    const digest = createHash('sha256').update(payload.reference).digest('hex').slice(0, 20).toUpperCase();
    const fbrInvoiceNo = `MOCK-${digest}`;
    return { fbrInvoiceNo, raw: { invoiceNumber: fbrInvoiceNo, mock: true } };
  }
}

/** Strip credential fields and the configured secret even if the remote server echoes it. */
export function redactFbr(value: unknown, token = env.FBR_TOKEN): unknown {
  if (typeof value === 'string') return token ? value.replaceAll(token, '[redacted]') : value;
  if (Array.isArray(value)) return value.map((item) => redactFbr(item, token));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/authorization|token|api.?key|secret/i.test(key) && (!token || !key.includes(token)))
      .map(([key, item]) => [key, redactFbr(item, token)]));
  }
  return value;
}

const responseSchema = z.object({
  invoiceNumber: z.string().trim().regex(/^[A-Za-z0-9-]{1,100}$/).optional(),
  validationResponse: z.object({
    statusCode: z.string(),
    status: z.string().optional(),
    error: z.string().nullish(),
    invoiceStatuses: z.array(z.object({ statusCode: z.string(), error: z.string().nullish() })).nullish(),
  }).optional(),
});

const numericFields = new Set(['quantity', 'totalValues', 'valueSalesExcludingST', 'salesTaxApplicable']);
const rawJSON = (JSON as typeof JSON & { rawJSON(value: string): unknown }).rawJSON;
function encode(payload: FbrPayload): string {
  return JSON.stringify(payload.pral, (key, value: unknown) =>
    numericFields.has(key) && typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? rawJSON(value) : value);
}

export class PralFbrClient implements FbrClient {
  readonly connector = 'PRAL';
  constructor(private readonly endpoint: string, private readonly token: string, private readonly timeoutMs: number,
    private readonly request: typeof fetch = fetch) {}

  async submitInvoice(payload: FbrPayload) {
    let response: Response;
    let data: unknown;
    try {
      response = await this.request(this.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: encode(payload),
      });
      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let body = '';
      let bytes = 0;
      if (reader) {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 256_000) {
            await reader.cancel();
            throw new Error('Response limit exceeded');
          }
          body += decoder.decode(chunk.value, { stream: true });
        }
      }
      try { data = JSON.parse(body + decoder.decode()); } catch { data = null; }
    } catch {
      throw new FbrSubmissionError('PRAL did not confirm whether it accepted the document. Reconcile in PRAL before retrying.', 'unknown');
    }
    const raw = redactFbr(data, this.token);
    const parsed = responseSchema.safeParse(raw);
    const result = parsed.success ? parsed.data : undefined;
    const validation = result?.validationResponse;
    if (response.status === 429 && !result?.invoiceNumber) throw new FbrSubmissionError('PRAL rate limited the submission', 'retry', raw);
    if (response.ok && result?.invoiceNumber && validation?.statusCode === '00' &&
        validation.status?.toLowerCase() !== 'invalid' && !validation.invoiceStatuses?.some((line) => line.statusCode !== '00')) {
      return { fbrInvoiceNo: result.invoiceNumber, raw };
    }
    if (!result?.invoiceNumber && (validation?.statusCode === '01' ||
        validation?.status?.toLowerCase() === 'invalid' || validation?.invoiceStatuses?.some((line) => line.statusCode !== '00'))) {
      const reason = (validation?.error?.trim() || validation?.invoiceStatuses?.find((line) => line.error?.trim())?.error)
        ?.replace(/\s+/g, ' ').slice(0, 300);
      throw new FbrSubmissionError(reason ? `PRAL rejected the document. ${reason}` : 'PRAL rejected the document.', 'rejected', raw);
    }
    if ([400, 401, 403, 404, 422].includes(response.status) && !result?.invoiceNumber) {
      throw new FbrSubmissionError(`PRAL refused the request (HTTP ${response.status})`, 'rejected', raw);
    }
    throw new FbrSubmissionError('PRAL returned no confirmed invoice number. Reconcile in PRAL before retrying.', 'unknown', raw);
  }
}

export interface FbrRuntime {
  mode: FbrMode;
  client: FbrClient | null;
}

export const fbrRuntime: FbrRuntime = {
  mode: env.FBR_MODE,
  client: env.FBR_MODE === 'off' ? null
    : env.NODE_ENV !== 'test' && env.FBR_BASE_URL && env.FBR_TOKEN ? new PralFbrClient(env.FBR_BASE_URL, env.FBR_TOKEN, env.FBR_TIMEOUT_MS)
      : new MockFbrClient(),
};
