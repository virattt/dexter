import { AsyncLocalStorage } from 'node:async_hooks';
import type { CronDeliveryTarget } from './types.js';

export type CronSessionContext = {
  sessionKey: string;
  deliveryTarget?: CronDeliveryTarget;
};

const storage = new AsyncLocalStorage<CronSessionContext>();

export function runWithCronContext<T>(context: CronSessionContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function getCronContext(): CronSessionContext | undefined {
  return storage.getStore();
}
