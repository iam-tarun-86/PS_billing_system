import { describe, expect, it } from 'vitest';
import {
  DEFAULT_YEAR_END,
  detectPendingRollover,
  getPeriodForDate,
  prepareArchivedBillDelete,
  prepareArchivedBillEdit,
  prepareRolloverSnapshot
} from '../billing/yearEnd';

const makeDb = (transactions = []) => ({
  products: [
    { code: 'M47', name: 'JEERA', unit: 'kg', sellingPrice: 380, currentStock: 10 },
    { code: 'B01', name: 'HAMAM', unit: 'piece', sellingPrice: 39, currentStock: 20 }
  ],
  transactions,
  settings: {
    shopName: 'TEST SHOP',
    billCounter: { date: '01/04/2027', next: 1 },
    codeRenames: [{ from: 'OLD', to: 'M47', at: '2026-10-01T00:00:00.000Z' }]
  }
});

describe('financial year rollover domain logic (April 1)', () => {
  it('computes Indian Financial Year periods around the April 1 boundary', () => {
    expect(getPeriodForDate(new Date(2026, 8, 15), DEFAULT_YEAR_END)).toMatchObject({
      period: '2026-27', startDate: '01/04/2026', endDate: '31/03/2027'
    });
    expect(getPeriodForDate(new Date(2027, 2, 31), DEFAULT_YEAR_END)).toMatchObject({
      period: '2026-27', startDate: '01/04/2026', endDate: '31/03/2027'
    });
    expect(getPeriodForDate(new Date(2027, 3, 1), DEFAULT_YEAR_END)).toMatchObject({
      period: '2027-28', startDate: '01/04/2027', endDate: '31/03/2028'
    });
  });

  it('returns null during the active financial year (e.g. Sep-Dec 2026 bills on Dec 2, 2026)', () => {
    const db = makeDb([
      { id: 'b1', invoiceNo: 1, date: '15/09/2026', netTotal: 150, items: [] },
      { id: 'b2', invoiceNo: 2, date: '02/12/2026', netTotal: 250, items: [] }
    ]);
    expect(detectPendingRollover(db, new Date(2026, 11, 2))).toBeNull();
    expect(detectPendingRollover(db, new Date(2027, 2, 31))).toBeNull();
  });

  it('detects pending rollover on April 1 and closes oldest overdue year first', () => {
    const db = makeDb([
      { id: 'old-25', invoiceNo: 1, date: '10/01/2026', netTotal: 100, items: [] },
      { id: 'fy-26', invoiceNo: 2, date: '20/11/2026', netTotal: 300, items: [] },
      { id: 'fy-27', invoiceNo: 1, date: '01/04/2027', netTotal: 50, items: [] }
    ]);

    const first = detectPendingRollover(db, new Date(2027, 3, 1));
    expect(first).toMatchObject({ period: '2025-26', count: 1, netTotal: 100 });

    const { updatedDatabase: afterFirst } = prepareRolloverSnapshot(db, first, new Date(2027, 3, 1));
    expect(afterFirst.transactions.map((t) => t.id)).toEqual(['fy-26', 'fy-27']);

    const second = detectPendingRollover(afterFirst, new Date(2027, 3, 1));
    expect(second).toMatchObject({ period: '2026-27', count: 1, netTotal: 300 });

    const { updatedDatabase: afterSecond } = prepareRolloverSnapshot(afterFirst, second, new Date(2027, 3, 1));
    expect(afterSecond.transactions.map((t) => t.id)).toEqual(['fy-27']);
    expect(detectPendingRollover(afterSecond, new Date(2027, 3, 1))).toBeNull();
  });

  it('preserves products, settings, billCounter, and codeRenames without mutating input', () => {
    const db = makeDb([
      { id: 'b1', invoiceNo: 1, date: '15/09/2026', netTotal: 190, items: [{ code: 'M47', qty: 0.5, totalPrice: 190 }] }
    ]);
    const before = structuredClone(db);
    const pending = detectPendingRollover(db, new Date(2027, 3, 1));
    const { archiveData, updatedDatabase } = prepareRolloverSnapshot(db, pending, new Date(2027, 3, 1));

    expect(db).toEqual(before);
    expect(archiveData).toMatchObject({ period: '2026-27', count: 1, netTotal: 190 });
    expect(updatedDatabase.transactions).toEqual([]);
    expect(updatedDatabase.products).toEqual(db.products);
    expect(updatedDatabase.settings.billCounter).toEqual(db.settings.billCounter);
    expect(updatedDatabase.settings.codeRenames).toEqual(db.settings.codeRenames);
    expect(updatedDatabase.settings.yearEnd).toMatchObject({
      rolloverMonth: 4,
      rolloverDay: 1,
      lastArchivedPeriod: '2026-27'
    });
  });

  it('edits and deletes archived bills by id and reconciles live product stock without touching live bills', () => {
    const liveDb = makeDb([
      { id: 'live-1', invoiceNo: 1, date: '05/04/2027', netTotal: 39, items: [{ code: 'B01', qty: 1, totalPrice: 39 }] }
    ]);
    const archive = {
      period: '2026-27',
      startDate: '01/04/2026',
      endDate: '31/03/2027',
      count: 2,
      netTotal: 229,
      transactions: [
        {
          id: 'arch-1', invoiceNo: 10, date: '20/11/2026', time: '10:00:00',
          customerName: 'CASH', grossTotal: 190, netTotal: 190,
          items: [{ code: 'M47', name: 'JEERA', qty: 0.5, overridePrice: '380.00', totalPrice: 190, priceType: 'Quantity' }]
        },
        {
          id: 'arch-2', invoiceNo: 10, date: '21/11/2026', time: '11:00:00',
          customerName: 'CASH', grossTotal: 39, netTotal: 39,
          items: [{ code: 'B01', name: 'HAMAM', qty: 1, overridePrice: '39.00', totalPrice: 39, priceType: 'Fixed' }]
        }
      ]
    };

    // Edit arch-1 from 0.5kg to 0.25kg -> restores 0.25kg stock on M47
    const edited = prepareArchivedBillEdit({
      archive,
      database: liveDb,
      billItems: [{ code: 'M47', name: 'JEERA', qty: 0.25, overridePrice: '380.00', totalPrice: 95, priceType: 'Quantity' }],
      customer: { name: 'RAJA', mobile: '9999999999', address: '' },
      charges: { discount: '', rent: '', coolie: '', advance: '' },
      originalBillId: 'arch-1'
    });
    expect(edited.invoice).toMatchObject({ id: 'arch-1', invoiceNo: 10, customerName: 'RAJA', netTotal: 95 });
    expect(edited.updatedArchive.netTotal).toBe(134);
    expect(edited.updatedDatabase.products[0].currentStock).toBe(10.25);
    expect(edited.updatedDatabase.transactions).toEqual(liveDb.transactions);

    // Delete arch-2 (same invoiceNo 10, different id) -> only arch-2 removed, B01 stock restored
    const deleted = prepareArchivedBillDelete({
      archive: edited.updatedArchive,
      database: edited.updatedDatabase,
      billId: 'arch-2'
    });
    expect(deleted.updatedArchive.transactions.map((t) => t.id)).toEqual(['arch-1']);
    expect(deleted.updatedArchive.count).toBe(1);
    expect(deleted.updatedArchive.netTotal).toBe(95);
    expect(deleted.updatedDatabase.products[1].currentStock).toBe(21);
  });
});
