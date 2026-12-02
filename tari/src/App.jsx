import { useDatabaseCommit } from './billing/useDatabaseCommit';
import { detectPendingRollover, prepareRolloverSnapshot } from './billing/yearEnd';
import React, { useState, useEffect, useMemo } from 'react';
import { readDatabase, writeDatabase, writeArchive, rolloverYear } from './utils/db';
import LoginScreen from './components/LoginScreen';
import BillingDashboard from './components/BillingDashboard';
import ProductManager from './components/ProductManager';
import SalesHistory from './components/SalesHistory';
import PrintReceiptModal from './components/PrintReceiptModal';
import YearEndModal from './components/YearEndModal';
import { isTauri, tauriAPI } from './utils/tauriBridge';

function App() {
  const [database, setDatabase] = useState(null);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [currentPage, setCurrentPage] = useState('billing'); // 'billing' | 'inventory' | 'history'
  const [activePrintInvoice, setActivePrintInvoice] = useState(null);
  const [printLanguage, setPrintLanguage] = useState('tamil'); // 'tamil' | 'english'
  const [loading, setLoading] = useState(true);
  const [isArchivingYear, setIsArchivingYear] = useState(false);
  const [rolloverError, setRolloverError] = useState('');
  const [archivedEditTarget, setArchivedEditTarget] = useState(null); // { period, archive, invoice }
  const [historyInitialPeriod, setHistoryInitialPeriod] = useState('current');

  // Load database from local/file storage on mount
  useEffect(() => {
    const loadData = async () => {
      try {
        const data = await readDatabase();
        setDatabase(data);
      } catch (err) {
        console.error('Failed to load database', err);
      } finally {
        setLoading(false);
      }
    };
    loadData();
  }, []);

  const { commit: handleUpdateDatabase, isPending } = useDatabaseCommit({
    write: writeDatabase,
    onCommitted: setDatabase,
    onFailure: (err) => {
      console.error('Failed to save database update', err);
      const detail = err?.message || String(err);
      if (isTauri()) {
        tauriAPI.logMessage('error', `Database save FAILED: ${detail}`);
      } else if (window.electronAPI && window.electronAPI.logMessage) {
        window.electronAPI.logMessage('error', `Database save FAILED: ${detail}`);
      }
      alert(
        [
          'சேமிப்பு தோல்வி! இந்த பில் சேமிக்கப்படவில்லை.',
          'SAVE FAILED - this bill was NOT stored.',
          '',
          detail,
          '',
          'மீண்டும் முயற்சிக்கவும் அல்லது உதவியை அணுகவும். / Try again, or get help before continuing.'
        ].join(String.fromCharCode(10))
      );
    }
  });

  const pendingRollover = useMemo(
    () => (isLoggedIn && database ? detectPendingRollover(database) : null),
    [isLoggedIn, database]
  );

  const handleConfirmRollover = async () => {
    if (!pendingRollover || isArchivingYear) return;
    setIsArchivingYear(true);
    setRolloverError('');
    try {
      const { archiveData, updatedDatabase } = prepareRolloverSnapshot(database, pendingRollover);
      const ok = await rolloverYear(pendingRollover.period, archiveData, updatedDatabase);
      if (ok !== true) throw new Error('Year-end archive write did not complete');
      setDatabase(updatedDatabase);
      if (isTauri()) {
        tauriAPI.logMessage(
          'info',
          `Year-end rollover completed for FY ${pendingRollover.period}: archived ${pendingRollover.count} bills.`
        );
      }
    } catch (err) {
      const detail = err?.message || String(err);
      console.error('Year-end rollover failed', err);
      setRolloverError(detail);
      if (isTauri()) {
        tauriAPI.logMessage('error', `Year-end rollover FAILED: ${detail}`);
      }
    } finally {
      setIsArchivingYear(false);
    }
  };

  const handleSaveArchivedBill = async (period, updatedArchive, updatedDatabase, updatedInvoice) => {
    try {
      const archiveSaved = await writeArchive(period, updatedArchive);
      if (archiveSaved !== true) {
        alert(
          'சேமிப்பு தோல்வி! பழைய ஆண்டு பில் சேமிக்கப்படவில்லை.\nSAVE FAILED - archived bill was NOT stored.'
        );
        return false;
      }
      const dbSaved = await handleUpdateDatabase(updatedDatabase);
      if (dbSaved !== true) return false;
      setArchivedEditTarget({ period, archive: updatedArchive, invoice: updatedInvoice });
      return true;
    } catch (err) {
      console.error('Failed to save archived bill', err);
      alert(
        'சேமிப்பு தோல்வி! பழைய ஆண்டு பில் சேமிக்கப்படவில்லை.\nSAVE FAILED - archived bill was NOT stored.'
      );
      return false;
    }
  };

  const handleLoginSuccess = () => {
    setIsLoggedIn(true);
    setCurrentPage('billing');
    if (window.electronAPI && window.electronAPI.onLoginSuccess) {
      window.electronAPI.onLoginSuccess();
    }
  };

  const handleLogOut = () => {
    setArchivedEditTarget(null);
    setHistoryInitialPeriod('current');
    setIsLoggedIn(false);
    if (isTauri()) {
      tauriAPI.onLogout();
    } else if (window.electronAPI && window.electronAPI.onLogout) {
      window.electronAPI.onLogout();
    }
  };

  if (loading) {
    return (
      <div style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        width: '100vw',
        background: '#09090b',
        color: '#fafafa',
        fontFamily: 'sans-serif'
      }}>
        <div style={{
          width: '40px',
          height: '40px',
          border: '4px solid #27272a',
          borderTopColor: '#3b82f6',
          borderRadius: '50%',
          animation: 'spin 1s linear infinite',
          marginBottom: '16px'
        }} />
        <span style={{ fontSize: '14px', color: '#a1a1aa' }}>
          பக்கத்தை ஏற்றுகிறது... / Loading system...
        </span>
        <style dangerouslySetInnerHTML={{__html: `
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
        `}} />
      </div>
    );
  }

  // Render Login Lock screen if not authorized
  if (!isLoggedIn) {
    return <LoginScreen onLogin={handleLoginSuccess} />;
  }

  const isBlocked = isPending || !!pendingRollover;

  return (
    <>
    <div className="app-container" inert={isBlocked} aria-busy={isBlocked}>
      
      {/* Route mapping based on currentPage */}
      {currentPage === 'billing' && (
        <BillingDashboard 
          database={database}
          onUpdateDatabase={handleUpdateDatabase}
          onLogOut={handleLogOut}
          onNavigateToInventory={() => {
            setArchivedEditTarget(null);
            setCurrentPage('inventory');
          }}
          onNavigateToHistory={() => {
            setArchivedEditTarget(null);
            setHistoryInitialPeriod('current');
            setCurrentPage('history');
          }}
          onPrintReceipt={(invoice, lang) => {
            setPrintLanguage(lang);
            setActivePrintInvoice(invoice);
          }}
          isPrintModalOpen={!!activePrintInvoice}
          archivedEditTarget={archivedEditTarget}
          onSaveArchivedBill={handleSaveArchivedBill}
          onExitArchivedEdit={(period) => {
            setArchivedEditTarget(null);
            setHistoryInitialPeriod(period || 'current');
            setCurrentPage('history');
          }}
        />
      )}

      {currentPage === 'inventory' && (
        <ProductManager 
          database={database}
          onUpdateDatabase={handleUpdateDatabase}
          onBack={() => setCurrentPage('billing')}
          isPrintModalOpen={!!activePrintInvoice}
        />
      )}

      {currentPage === 'history' && (
        <SalesHistory 
          database={database}
          onUpdateDatabase={handleUpdateDatabase}
          onBack={() => {
            setHistoryInitialPeriod('current');
            setCurrentPage('billing');
          }}
          onPrintReceipt={(invoice, lang = 'tamil') => {
            setPrintLanguage(lang);
            setActivePrintInvoice(invoice);
          }}
          isPrintModalOpen={!!activePrintInvoice}
          initialPeriod={historyInitialPeriod}
          onEditArchivedBill={(period, archive, invoice) => {
            setArchivedEditTarget({ period, archive, invoice });
            setCurrentPage('billing');
          }}
        />
      )}

      {/* Popups (Print Receipt Modal) */}
      {activePrintInvoice && (
        <PrintReceiptModal 
          invoice={activePrintInvoice}
          settings={database.settings}
          printLanguage={printLanguage}
          onClose={() => setActivePrintInvoice(null)}
        />
      )}

    </div>
    {pendingRollover && (
      <YearEndModal
        pendingRollover={pendingRollover}
        onConfirm={handleConfirmRollover}
        isArchiving={isArchivingYear}
        error={rolloverError}
      />
    )}
    {isPending && currentPage !== 'billing' && (
      <div role="status" style={{ position: 'fixed', bottom: 12, left: '50%', background: '#ffffff', color: '#000000', padding: '10px 18px', border: '2px solid #15803d', zIndex: 2000 }}>
        சேமிக்கிறது... / Saving...
      </div>
    )}
    </>
  );
}

export default App;
