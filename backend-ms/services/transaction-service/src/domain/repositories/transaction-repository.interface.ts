import { Transaction, TransactionStatus } from '../entities/transaction.entity.js';
import type { OutboxEventDraft } from '../../shared/infrastructure/messaging/outbox-publisher.js';

export interface ListTransactionsOptions {
  page?: number;
  limit?: number;
  status?: string;
  type?: string;
  userId?: string;
  search?: string;
}

export interface ITransactionRepository {
  findById(id: string, tenantId?: string): Promise<Transaction | null>;
  findByReferenceId(referenceId: string, tenantId?: string): Promise<Transaction[]>;
  findByProviderSessionId(sessionId: string, tenantId?: string): Promise<Transaction | null>;
  findAll(tenantId?: string, options?: ListTransactionsOptions): Promise<{ transactions: Transaction[]; total: number }>;
  save(transaction: Transaction): Promise<void>;
  update(transaction: Transaction): Promise<void>;
  updateWithOutbox?(transaction: Transaction, outboxEvents: OutboxEventDraft[]): Promise<void>;
  updateAtomic?(transaction: Transaction, expectedStatus?: TransactionStatus): Promise<boolean>;
  updateAtomicWithOutbox?(transaction: Transaction, expectedStatus: TransactionStatus, outboxEvents: OutboxEventDraft[]): Promise<boolean>;
  delete(id: string, tenantId?: string): Promise<boolean>;
}
