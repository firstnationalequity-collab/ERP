import type PgBoss from 'pg-boss';
import { fbrRuntime } from '../modules/finance/fbr-client';
import { dueFbr, runFbrSubmission } from '../modules/finance/fbr.service';

export const FBR_DISPATCH_QUEUE = 'fbr-outbox';
export const FBR_SUBMIT_QUEUE = 'fbr-submit';

export async function registerFbrJobs(boss: PgBoss, runtime = fbrRuntime) {
  if (runtime.mode === 'off') return;
  await boss.createQueue(FBR_DISPATCH_QUEUE);
  await boss.createQueue(FBR_SUBMIT_QUEUE, { name: FBR_SUBMIT_QUEUE, policy: 'stately' });
  await boss.work(FBR_DISPATCH_QUEUE, async () => {
    for (const row of await dueFbr(runtime)) {
      await boss.send(FBR_SUBMIT_QUEUE, row, { singletonKey: row.id, retryLimit: 2, retryBackoff: true, retryDelay: 30 });
    }
  });
  await boss.work<{ id: string; companyId: string }>(FBR_SUBMIT_QUEUE, async ([job]) => {
    if (job) await runFbrSubmission(job.data, runtime);
  });
  await boss.schedule(FBR_DISPATCH_QUEUE, '* * * * *');
  await boss.send(FBR_DISPATCH_QUEUE, {});
}
