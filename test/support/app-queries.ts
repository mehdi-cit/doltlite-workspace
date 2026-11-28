// The "application" code of the scenarios: plain functions on the public Workspace API, written the way a developer would.
// It is NOT a library feature. It uses only what it needs from crm.db and billing.db and ignores the other tables (D41).
import type { ExecuteResult } from "../../src/types.js";
import type { Workspace } from "../../src/workspace.js";

export interface CustomerRow { id: string; display_name: string }
export interface InvoiceRow { id: number; total_cents: number; status: string }

export async function listActiveCustomers(ws: Workspace, tier: string): Promise<CustomerRow[]> {
  return (await ws.queryInstance("crm", "SELECT id, display_name FROM customers WHERE active = 1 AND tier = ? ORDER BY id", [tier])) as CustomerRow[];
}

export function upgradeCustomer(ws: Workspace, id: string, tier: string): Promise<ExecuteResult> {
  return ws.executeInstance("crm", "UPDATE customers SET tier = ? WHERE id = ?", [tier, id]);
}

export function addCustomer(ws: Workspace, id: string, name: string): Promise<ExecuteResult> {
  return ws.executeInstance("crm", "INSERT INTO customers (id, display_name, tier, active) VALUES (?, ?, 'free', 1)", [id, name]);
}

export async function openInvoicesFor(ws: Workspace, customerId: string): Promise<InvoiceRow[]> {
  return (await ws.queryInstance("billing", "SELECT id, total_cents, status FROM invoices WHERE customer_id = ? AND status <> 'paid' ORDER BY id", [customerId])) as InvoiceRow[];
}

export function markInvoicePaid(ws: Workspace, invoiceId: number): Promise<ExecuteResult> {
  return ws.executeInstance("billing", "UPDATE invoices SET status = 'paid' WHERE id = ?", [invoiceId]);
}

export async function createDraftInvoice(ws: Workspace, customerId: string, totalCents: number): Promise<number> {
  const r = await ws.executeInstance("billing", "INSERT INTO invoices (customer_id, total_cents, status) VALUES (?, ?, 'draft')", [customerId, totalCents]);
  return Number(r.lastInsertRowid);
}
