// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import {
  listArchives,
  readArchive,
  readDatabase,
  rolloverYear,
  writeArchive,
  writeDatabase
} from '../utils/db';
import { normalizeDatabase } from '../utils/normalize';

vi.mock('../utils/db', () => ({
  readDatabase: vi.fn(),
  writeDatabase: vi.fn(),
  listArchives: vi.fn(),
  readArchive: vi.fn(),
  writeArchive: vi.fn(),
  rolloverYear: vi.fn()
}));

vi.mock('../components/LoginScreen', () => ({
  default: ({ onLogin }) => <button onClick={onLogin}>Test login</button>
}));

vi.mock('../components/PrintReceiptModal', () => ({
  default: ({ invoice, printLanguage, onClose }) => (
    <div data-testid="receipt" data-language={printLanguage}>
      {invoice.netTotal}
      <button onClick={onClose}>Close receipt</button>
    </div>
  )
}));

const openApp = async () => {
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Test login' }));
};

beforeEach(() => {
  vi.clearAllMocks();
  writeDatabase.mockResolvedValue(true);
  listArchives.mockResolvedValue([]);
  writeArchive.mockResolvedValue(true);
  rolloverYear.mockResolvedValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('mandatory year-end rollover and closed-year history', () => {
  it('blocks billing with a mandatory rollover dialog when an overdue financial year exists, ignores Escape, and unlocks after confirmed rollover', async () => {
    const overdueDb = normalizeDatabase({
      products: [
        { code: 'M47', name: 'JEERA', tamilName: 'சீரகம்', group: 'Groceries', unit: 'kg',
          priceType: 'Quantity', sellingPrice: 380, mrp: 400, currentStock: 10, slabs: [] }
      ],
      transactions: [
        {
          id: 'old-fy-bill', invoiceNo: 1, date: '15/01/2025', timestamp: '2025-01-15T10:00:00.000Z',
          customerName: 'CASH', grossTotal: 190, netTotal: 190,
          items: [{ code: 'M47', qty: 0.5, overridePrice: '380.00', totalPrice: 190, priceType: 'Quantity' }]
        }
      ],
      settings: { shopName: 'TEST SHOP' }
    });
    readDatabase.mockResolvedValue(overdueDb);

    await openApp();

    // Mandatory dialog appears and background container is inert
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('2024-25');
    expect(document.querySelector('.app-container').hasAttribute('inert')).toBe(true);

    // Escape cannot dismiss it
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Failed rollover keeps dialog open for retry
    rolloverYear.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: /Archive FY 2024-25/ }));
    await waitFor(() => expect(screen.getByText(/Rollover failed/)).toBeTruthy());
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Successful retry unlocks billing and trims live transactions
    rolloverYear.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: /Archive FY 2024-25/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector('.app-container').hasAttribute('inert')).toBe(false);
    expect(rolloverYear).toHaveBeenCalledTimes(2);
    const [period, archivePayload, trimmedDb] = rolloverYear.mock.calls[1];
    expect(period).toBe('2024-25');
    expect(archivePayload.count).toBe(1);
    expect(trimmedDb.transactions).toHaveLength(0);
    expect(trimmedDb.products).toHaveLength(1);
  });

  it('loads archived years in Sales History and supports View, Reprint, Edit, and Delete with stock reconciliation', async () => {
    const today = new Date();
    const todayStr = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
    const liveDb = normalizeDatabase({
      products: [
        { code: 'M47', name: 'JEERA', tamilName: 'சீரகம்', group: 'Groceries', unit: 'kg',
          priceType: 'Quantity', sellingPrice: 380, mrp: 400, currentStock: 10, slabs: [] },
        { code: 'B01', name: 'HAMAM', tamilName: 'ஹமாம்', group: 'Soap', unit: 'piece',
          priceType: 'Fixed', sellingPrice: 39, mrp: 40, currentStock: 20, slabs: [] }
      ],
      transactions: [
        {
          id: 'live-bill', invoiceNo: 1, date: todayStr, timestamp: today.toISOString(),
          customerName: 'LIVE', grossTotal: 39, netTotal: 39,
          items: [{ code: 'B01', qty: 1, overridePrice: '39.00', totalPrice: 39, priceType: 'Fixed' }]
        }
      ],
      settings: { shopName: 'TEST SHOP', billCounter: { date: todayStr, next: 2 } }
    });
    const archivedData = {
      period: '2025-26',
      startDate: '01/04/2025',
      endDate: '31/03/2026',
      count: 1,
      netTotal: 190,
      transactions: [
        {
          id: 'arch-bill-1', invoiceNo: 42, date: '10/11/2025', time: '14:00:00',
          customerName: 'OLD CUSTOMER', grossTotal: 190, netTotal: 190,
          items: [{ code: 'M47', name: 'JEERA', tamilName: 'சீரகம்', unit: 'kg', qty: 0.5, overridePrice: '380.00', totalPrice: 190, priceType: 'Quantity', slabs: [] }]
        }
      ]
    };

    readDatabase.mockResolvedValue(liveDb);
    listArchives.mockResolvedValue([
      { period: '2025-26', startDate: '01/04/2025', endDate: '31/03/2026', count: 1, netTotal: 190 }
    ]);
    readArchive.mockResolvedValue(archivedData);

    await openApp();
    // No rollover dialog because live bill is in current FY
    await waitFor(() => expect(document.querySelector('.billing-table')).not.toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();

    // Go to History and select archived FY 2025-26
    fireEvent.click(screen.getByRole('button', { name: /History/ }));
    const yearSelect = await screen.findByLabelText('Financial Year');
    await waitFor(() => expect(yearSelect.textContent).toContain('FY 2025-26'));
    fireEvent.change(yearSelect, { target: { value: '2025-26' } });

    await screen.findByText('OLD CUSTOMER');

    // Reprint works without writing
    fireEvent.click(screen.getByRole('button', { name: /அச்சிடு \/ Print/ }));
    expect(screen.getByTestId('receipt').textContent).toContain('190');
    expect(writeArchive).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close receipt' }));

    // Edit archived bill opens BillingDashboard with archived banner, saves to writeArchive + adjusts stock in writeDatabase
    fireEvent.click(screen.getByRole('button', { name: /திருத்து \/ Edit/ }));
    await screen.findByText(/Archived Bill — FY 2025-26/);
    const inputs = document.querySelector('.billing-table tbody tr').querySelectorAll('input');
    fireEvent.change(inputs[1], { target: { value: '0.250' } });
    fireEvent.keyDown(window, { key: 'F10' });

    await waitFor(() => expect(writeArchive).toHaveBeenCalledTimes(1));
    expect(writeArchive.mock.calls[0][0]).toBe('2025-26');
    expect(writeArchive.mock.calls[0][1].transactions[0].netTotal).toBe(95);
    await waitFor(() => expect(writeDatabase).toHaveBeenCalledTimes(1));
    expect(writeDatabase.mock.calls[0][0].products[0].currentStock).toBe(10.25);
    expect(writeDatabase.mock.calls[0][0].transactions).toHaveLength(1); // live bills untouched

    // Return to History via Escape and delete the archived bill
    readArchive.mockResolvedValue(writeArchive.mock.calls[0][1]);
    fireEvent.keyDown(window, { key: 'Escape' });
    await screen.findByText('OLD CUSTOMER');

    fireEvent.click(screen.getByRole('button', { name: /நீக்கு \/ Delete/ }));
    await waitFor(() => expect(writeArchive).toHaveBeenCalledTimes(2));
    expect(writeArchive.mock.calls[1][1].transactions).toHaveLength(0);
    await waitFor(() => expect(writeDatabase).toHaveBeenCalledTimes(2));
    expect(writeDatabase.mock.calls[1][0].products[0].currentStock).toBe(10.5);
  });

  it('shows Enter (not F2) in shortcuts and makes Visualize Sales archive-aware across Current and Archived years', async () => {
    const today = new Date();
    const todayStr = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
    const liveDb = normalizeDatabase({
      products: [
        { code: 'B01', name: 'HAMAM', tamilName: 'ஹமாம்', group: 'Soap', unit: 'piece',
          priceType: 'Fixed', sellingPrice: 39, mrp: 40, currentStock: 20, slabs: [] }
      ],
      transactions: [
        {
          id: 'live-bill', invoiceNo: 1, date: todayStr, timestamp: today.toISOString(),
          customerName: 'LIVE', grossTotal: 39, netTotal: 39,
          items: [{ code: 'B01', qty: 1, overridePrice: '39.00', totalPrice: 39, priceType: 'Fixed' }]
        }
      ],
      settings: { shopName: 'TEST SHOP', billCounter: { date: todayStr, next: 2 } }
    });
    const archivedData = {
      period: '2025-26',
      startDate: '01/04/2025',
      endDate: '31/03/2026',
      count: 1,
      netTotal: 190,
      transactions: [
        {
          id: 'arch-bill-1', invoiceNo: 42, date: '10/11/2025', time: '14:00:00',
          customerName: 'OLD CUSTOMER', grossTotal: 190, netTotal: 190,
          items: [{ code: 'B01', name: 'HAMAM', tamilName: 'ஹமாம்', unit: 'piece', qty: 1, overridePrice: '190.00', totalPrice: 190, priceType: 'Fixed', slabs: [] }]
        }
      ]
    };

    readDatabase.mockResolvedValue(liveDb);
    listArchives.mockResolvedValue([
      { period: '2025-26', startDate: '01/04/2025', endDate: '31/03/2026', count: 1, netTotal: 190 }
    ]);
    readArchive.mockResolvedValue(archivedData);

    await openApp();
    await waitFor(() => expect(document.querySelector('.billing-table')).not.toBeNull());

    // Shortcuts legend shows Enter for search and no longer shows F2
    expect(screen.getByText(/பொருள் தேட \/ Search Items/)).toBeTruthy();
    expect(screen.queryByText('F2')).toBeNull();

    // Open History -> Visualize Sales in Current Year includes archived years in Yearly view
    fireEvent.click(screen.getByRole('button', { name: /History/ }));
    const yearSelect = await screen.findByLabelText('Financial Year');
    await waitFor(() => expect(yearSelect.textContent).toContain('FY 2025-26'));

    fireEvent.click(screen.getByRole('button', { name: /Visualize Sales/ }));
    fireEvent.click(screen.getByRole('button', { name: /வருடாந்திர \/ Yearly/ }));
    await waitFor(() => expect(screen.getByText('₹229.00')).toBeTruthy());

    // Close visualizer, switch to archived FY 2025-26, and verify Monthly view shows ₹190.00
    fireEvent.click(screen.getByRole('button', { name: /Close \(Esc\)/ }));
    fireEvent.change(yearSelect, { target: { value: '2025-26' } });
    await screen.findByText('OLD CUSTOMER');

    fireEvent.click(screen.getByRole('button', { name: /Visualize Sales/ }));
    fireEvent.click(screen.getByRole('button', { name: /மாதாந்திர \/ Monthly/ }));
    const modal = document.querySelector('.modal-content');
    expect(modal.textContent).toContain('₹190.00');
    expect(modal.textContent).toContain('நவ');
  });
});
