import { round2 } from '../utils/normalize';
import { calculateBillTotals } from './pricing';
import { getBillItems } from './drafts';
import { adjustStock } from './transactions';

export const DEFAULT_YEAR_END = {
  rolloverMonth: 4, // April 1 — Indian Financial Year
  rolloverDay: 1
};

const pad2 = (n) => String(n).padStart(2, '0');
const dateKeyOf = (y, m, d) => y * 10000 + m * 100 + d;

const resolveConfig = (database) => {
  const raw = database?.settings?.yearEnd;
  const rolloverMonth = Number(raw?.rolloverMonth) >= 1 && Number(raw?.rolloverMonth) <= 12
    ? Number(raw.rolloverMonth)
    : DEFAULT_YEAR_END.rolloverMonth;
  const rolloverDay = Number(raw?.rolloverDay) >= 1 && Number(raw?.rolloverDay) <= 28
    ? Number(raw.rolloverDay)
    : DEFAULT_YEAR_END.rolloverDay;
  return { rolloverMonth, rolloverDay };
};

export const parseTransactionDate = (tx) => {
  if (tx?.date) {
    const parts = String(tx.date).split('/');
    if (parts.length === 3) {
      const day = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10);
      const year = parseInt(parts[2], 10);
      if (year > 1990 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return { year, month, day };
      }
    }
  }
  if (tx?.year && tx?.month && tx?.day) {
    return { year: Number(tx.year), month: Number(tx.month), day: Number(tx.day) };
  }
  if (tx?.timestamp) {
    const d = new Date(tx.timestamp);
    if (!Number.isNaN(d.getTime())) {
      return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
    }
  }
  return null;
};

/**
 * Computes the financial-year period metadata for a given date.
 * With default April 1 rollover:
 *   - 01/04/2026 .. 31/03/2027 -> period "2026-27"
 *   - 01/04/2027 .. 31/03/2028 -> period "2027-28"
 */
export const getPeriodForDate = (input, config = DEFAULT_YEAR_END) => {
  const { rolloverMonth, rolloverDay } = config;
  const parts = input instanceof Date
    ? { year: input.getFullYear(), month: input.getMonth() + 1, day: input.getDate() }
    : input;

  const currentKey = dateKeyOf(parts.year, parts.month, parts.day);
  const boundaryThisYear = dateKeyOf(parts.year, rolloverMonth, rolloverDay);
  const startYear = currentKey >= boundaryThisYear ? parts.year : parts.year - 1;
  const endYear = startYear + 1;

  // End date is the day before next year's rollover boundary
  const endDateObj = new Date(endYear, rolloverMonth - 1, rolloverDay - 1);
  const endMonth = endDateObj.getMonth() + 1;
  const endDay = endDateObj.getDate();

  const period = `${startYear}-${String(endYear).slice(-2)}`;
  return {
    period,
    startYear,
    endYear,
    startDate: `${pad2(rolloverDay)}/${pad2(rolloverMonth)}/${startYear}`,
    endDate: `${pad2(endDay)}/${pad2(endMonth)}/${endYear}`,
    startKey: dateKeyOf(startYear, rolloverMonth, rolloverDay),
    endKey: dateKeyOf(endDateObj.getFullYear(), endMonth, endDay)
  };
};

export const getCurrentPeriod = (now = new Date(), database = null) =>
  getPeriodForDate(now, resolveConfig(database));

/**
 * Returns the oldest completed financial year that still has live bills in
 * database.transactions, or null if all live bills belong to the current period.
 */
export const detectPendingRollover = (database, now = new Date()) => {
  const transactions = database?.transactions;
  if (!Array.isArray(transactions) || transactions.length === 0) return null;

  const config = resolveConfig(database);
  const current = getPeriodForDate(now, config);
  const overdueByPeriod = new Map();

  for (const tx of transactions) {
    const parts = parseTransactionDate(tx);
    if (!parts) continue;
    const key = dateKeyOf(parts.year, parts.month, parts.day);
    if (key < current.startKey) {
      const p = getPeriodForDate(parts, config);
      if (!overdueByPeriod.has(p.period)) {
        overdueByPeriod.set(p.period, { ...p, transactions: [] });
      }
      overdueByPeriod.get(p.period).transactions.push(tx);
    }
  }

  if (overdueByPeriod.size === 0) return null;

  // Close oldest overdue period first
  const oldestKey = [...overdueByPeriod.keys()].sort()[0];
  const group = overdueByPeriod.get(oldestKey);
  const netTotal = round2(
    group.transactions.reduce((sum, tx) => sum + (Number(tx.netTotal) || 0), 0)
  );

  return {
    period: group.period,
    startDate: group.startDate,
    endDate: group.endDate,
    count: group.transactions.length,
    netTotal,
    transactions: group.transactions
  };
};

/**
 * Splits live database.transactions into the closed-year archive payload and the
 * trimmed live database. Products, prices, slabs, settings, and billCounter are preserved.
 */
export const prepareRolloverSnapshot = (database, pendingRollover, now = new Date()) => {
  const config = resolveConfig(database);
  const archivedIds = new Set(pendingRollover.transactions.map((tx) => tx.id));
  const remainingTransactions = (database.transactions || []).filter(
    (tx) => !archivedIds.has(tx.id)
  );

  const archiveData = {
    period: pendingRollover.period,
    startDate: pendingRollover.startDate,
    endDate: pendingRollover.endDate,
    archivedAt: now.toISOString(),
    count: pendingRollover.transactions.length,
    netTotal: round2(
      pendingRollover.transactions.reduce((sum, tx) => sum + (Number(tx.netTotal) || 0), 0)
    ),
    transactions: pendingRollover.transactions
  };

  const updatedDatabase = {
    ...database,
    transactions: remainingTransactions,
    settings: {
      ...database.settings,
      yearEnd: {
        ...database.settings?.yearEnd,
        rolloverMonth: config.rolloverMonth,
        rolloverDay: config.rolloverDay,
        lastArchivedPeriod: pendingRollover.period
      }
    }
  };

  return { archiveData, updatedDatabase };
};

/**
 * Updates a single bill inside a closed-year archive and computes the stock delta
 * on database.products without touching live database.transactions or billCounter.
 */
export const prepareArchivedBillEdit = ({
  archive,
  database,
  billItems,
  customer,
  charges,
  originalBillId
}) => {
  const items = getBillItems(billItems);
  if (!items.length) throw new Error('Cannot save an empty bill');

  const txList = Array.isArray(archive?.transactions) ? archive.transactions : [];
  const idx = txList.findIndex((tx) => tx.id === originalBillId);
  if (idx === -1) throw new Error('Archived bill no longer exists');

  const original = txList[idx];
  const totals = calculateBillTotals({ items, ...charges });
  const invoice = {
    ...original,
    customerName: customer.name,
    customerMobile: customer.mobile,
    customerAddress: customer.address,
    items,
    grossTotal: round2(totals.grossTotal),
    discount: round2(charges.discount),
    rent: round2(charges.rent),
    coolie: round2(charges.coolie),
    advance: round2(charges.advance),
    roundOff: totals.roundOff,
    netTotal: round2(totals.netTotal)
  };

  const nextTransactions = [...txList];
  nextTransactions[idx] = invoice;

  const updatedArchive = {
    ...archive,
    count: nextTransactions.length,
    netTotal: round2(
      nextTransactions.reduce((sum, tx) => sum + (Number(tx.netTotal) || 0), 0)
    ),
    transactions: nextTransactions
  };

  const updatedDatabase = {
    ...database,
    products: adjustStock(database.products, original.items, items)
  };

  return { invoice, updatedArchive, updatedDatabase };
};

/**
 * Deletes a single bill by immutable id from a closed-year archive and restores
 * its product stock in database.products.
 */
export const prepareArchivedBillDelete = ({ archive, database, billId }) => {
  const txList = Array.isArray(archive?.transactions) ? archive.transactions : [];
  const invoice = txList.find((tx) => tx.id === billId);
  if (!invoice) return null;

  const nextTransactions = txList.filter((tx) => tx.id !== billId);
  const updatedArchive = {
    ...archive,
    count: nextTransactions.length,
    netTotal: round2(
      nextTransactions.reduce((sum, tx) => sum + (Number(tx.netTotal) || 0), 0)
    ),
    transactions: nextTransactions
  };

  const updatedDatabase = {
    ...database,
    products: adjustStock(database.products, invoice.items, [])
  };

  return { invoice, updatedArchive, updatedDatabase };
};
