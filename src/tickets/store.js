// Storage for banquet orders: Azure Table Storage in production, memory in tests.
//
// Two tables:
//   ticketorders     one row per order (PartitionKey "order", RowKey = order id)
//   ticketinventory  one row ("meta", "inventory") holding seats sold, active
//                    seat holds and the next ticket number. Every change to it
//                    uses the row's ETag, so two buyers can never take the same
//                    seat or ticket number.

import { TableClient } from '@azure/data-tables';

export class Conflict extends Error {}

export const emptyInventory = () => ({ seatsSold: 0, nextTicket: 1, holds: {}, assigned: {} });

// Sandbox test orders go to their own tables (prefix "sandbox"), so going live
// starts from an empty roster with no cleanup.
export function tableStore(connectionString, prefix = '') {
  const orders = TableClient.fromConnectionString(connectionString, `${prefix}ticketorders`);
  const inventory = TableClient.fromConnectionString(connectionString, `${prefix}ticketinventory`);
  let ready;
  const ensure = () => (ready ??= Promise.all([orders.createTable(), inventory.createTable()]).catch((e) => { ready = undefined; throw e; }));

  return {
    async getInventory() {
      await ensure();
      try {
        const row = await inventory.getEntity('meta', 'inventory');
        return { doc: JSON.parse(row.data), etag: row.etag };
      } catch (e) {
        if (e.statusCode !== 404) throw e;
        try { await inventory.createEntity({ partitionKey: 'meta', rowKey: 'inventory', data: JSON.stringify(emptyInventory()) }); }
        catch (c) { if (c.statusCode !== 409) throw c; }
        const row = await inventory.getEntity('meta', 'inventory');
        return { doc: JSON.parse(row.data), etag: row.etag };
      }
    },
    async putInventory(doc, etag) {
      try { await inventory.updateEntity({ partitionKey: 'meta', rowKey: 'inventory', data: JSON.stringify(doc) }, 'Replace', { etag }); }
      catch (e) { if (e.statusCode === 412) throw new Conflict('inventory changed'); throw e; }
    },
    async putOrder(order) {
      await ensure();
      await orders.upsertEntity({ partitionKey: 'order', rowKey: order.id, status: order.status, data: JSON.stringify(order) }, 'Replace');
    },
    async getOrder(id) {
      await ensure();
      try { return JSON.parse((await orders.getEntity('order', id)).data); }
      catch (e) { if (e.statusCode === 404) return null; throw e; }
    },
    async listOrders() {
      await ensure();
      const out = [];
      for await (const row of orders.listEntities({ queryOptions: { filter: "PartitionKey eq 'order'" } })) out.push(JSON.parse(row.data));
      return out;
    }
  };
}

export function memoryStore() {
  let inv = { doc: emptyInventory(), etag: 1 };
  const orders = new Map();
  const copy = (x) => structuredClone(x);
  return {
    orders,
    get inventory() { return copy(inv.doc); },
    async getInventory() { return { doc: copy(inv.doc), etag: inv.etag }; },
    async putInventory(doc, etag) {
      if (etag !== inv.etag) throw new Conflict('inventory changed');
      inv = { doc: copy(doc), etag: inv.etag + 1 };
    },
    async putOrder(order) { orders.set(order.id, copy(order)); },
    async getOrder(id) { return orders.has(id) ? copy(orders.get(id)) : null; },
    async listOrders() { return [...orders.values()].map(copy); }
  };
}
