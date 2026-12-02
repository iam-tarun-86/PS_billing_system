import React, { useEffect, useRef } from 'react';
import { Archive, ShieldCheck, AlertTriangle } from 'lucide-react';

/**
 * Mandatory blocking modal displayed at startup when the financial year has rolled over
 * (April 1) and completed-year bills are still sitting in the live database.json.
 *
 * Cannot be dismissed with Escape or clicking outside so the live database stays fast.
 */
export default function YearEndModal({ pendingRollover, onConfirm, isArchiving, error }) {
  const confirmBtnRef = useRef(null);

  useEffect(() => {
    if (!isArchiving) {
      confirmBtnRef.current?.focus();
    }
  }, [isArchiving, error]);

  useEffect(() => {
    const blockKeys = (e) => {
      if (e.key === 'Enter' && !isArchiving) {
        e.preventDefault();
        e.stopPropagation();
        onConfirm();
        return;
      }
      // Block Escape and all billing/navigation hotkeys until rollover completes
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', blockKeys, true);
    return () => window.removeEventListener('keydown', blockKeys, true);
  }, [isArchiving, onConfirm]);

  if (!pendingRollover) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="year-end-title"
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(9, 9, 11, 0.82)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 3000,
        padding: '20px'
      }}
    >
      <div
        className="pos-card"
        style={{
          maxWidth: '540px',
          width: '100%',
          padding: '28px',
          background: '#ffffff',
          border: '2px solid #15803d',
          borderRadius: '12px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.45)',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', borderBottom: '1px solid var(--border-color)', paddingBottom: '14px' }}>
          <div style={{
            width: '44px',
            height: '44px',
            borderRadius: '10px',
            background: '#dcfce7',
            color: '#15803d',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0
          }}>
            <Archive size={24} />
          </div>
          <div>
            <h2 id="year-end-title" style={{ fontSize: '20px', fontWeight: '800', color: '#09090b', margin: 0 }}>
              நிதி ஆண்டு முடிவு / Financial Year-End Rollover
            </h2>
            <div style={{ fontSize: '12px', color: '#15803d', fontWeight: '700', marginTop: '2px' }}>
              FY {pendingRollover.period} ({pendingRollover.startDate} – {pendingRollover.endDate})
            </div>
          </div>
        </div>

        <p style={{ fontSize: '13.5px', lineHeight: '1.6', color: '#27272a', margin: 0 }}>
          புதிய நிதி ஆண்டு தொடங்கிவிட்டது. பில்லிங் வேகமாக இருக்க <strong>FY {pendingRollover.period}</strong> பில்களை தனிக் கோப்பில் (Archive) சேமித்து புதிய ஆண்டை தொடங்க வேண்டும்.
          <br />
          <span style={{ color: '#52525b', fontSize: '12.5px' }}>
            A new financial year has started. To keep billing fast, bills from <strong>FY {pendingRollover.period}</strong> must be archived into a separate year file before continuing.
          </span>
        </p>

        <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '12px',
          background: '#f8fafc',
          border: '1px solid var(--border-color)',
          borderRadius: '8px',
          padding: '14px'
        }}>
          <div>
            <div style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: '700' }}>
              மொத்த பில்கள் / Bills to Archive
            </div>
            <div style={{ fontSize: '22px', fontWeight: '800', fontFamily: 'var(--font-mono)', color: '#1d4ed8', marginTop: '4px' }}>
              {pendingRollover.count.toLocaleString('en-IN')}
            </div>
          </div>
          <div>
            <div style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: '700' }}>
              மொத்த விற்பனை / Total Sales
            </div>
            <div style={{ fontSize: '22px', fontWeight: '800', fontFamily: 'var(--font-mono)', color: '#15803d', marginTop: '4px' }}>
              ₹{Number(pendingRollover.netTotal || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
          </div>
        </div>

        <div style={{
          display: 'flex',
          gap: '10px',
          alignItems: 'flex-start',
          background: '#f0fdf4',
          border: '1px solid #86efac',
          borderRadius: '8px',
          padding: '12px',
          fontSize: '12px',
          color: '#166534',
          lineHeight: '1.5'
        }}>
          <ShieldCheck size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div>
            <strong>பாதுகாப்பு உறுதி / Safety Guaranteed:</strong> அனைத்து பொருட்கள், விலைகள், ஸ்லாப்கள் அப்படியே இருக்கும். பழைய ஆண்டு பில்களை <strong>History</strong> பக்கத்தில் எப்போது வேண்டுமானாலும் பார்க்கலாம், அச்சிடலாம், திருத்தலாம். மாற்றும் முன் முழு Backup சேமிக்கப்படும்.
          </div>
        </div>

        {error && (
          <div style={{
            display: 'flex',
            gap: '8px',
            alignItems: 'center',
            background: '#fef2f2',
            border: '1px solid #fca5a5',
            borderRadius: '8px',
            padding: '10px 12px',
            color: '#b91c1c',
            fontSize: '12.5px',
            fontWeight: '600'
          }}>
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>சேமிப்பு தோல்வி / Rollover failed: {error}. மீண்டும் முயற்சிக்கவும் / Please retry.</span>
          </div>
        )}

        <button
          ref={confirmBtnRef}
          type="button"
          className="btn-success"
          disabled={isArchiving}
          onClick={onConfirm}
          style={{
            width: '100%',
            padding: '14px 20px',
            fontSize: '15px',
            fontWeight: '800',
            background: isArchiving ? '#64748b' : '#15803d',
            color: '#ffffff',
            borderRadius: '8px',
            cursor: isArchiving ? 'wait' : 'pointer'
          }}
        >
          {isArchiving
            ? 'சேமிக்கிறது... காத்திருக்கவும் / Archiving Year... Please Wait'
            : `ஆண்டு முடித்து சேமி / Archive FY ${pendingRollover.period} & Start Fresh (Enter)`}
        </button>
      </div>
    </div>
  );
}
