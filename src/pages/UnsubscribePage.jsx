import { useState } from 'react';
import { unsubscribe } from '../services/subscribersService';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Opened from the link in a new-drop email: swagsee.com/?unsubscribe=<token>
export default function UnsubscribePage({ token, onLeave }) {
  const [status, setStatus] = useState(UUID.test(token) ? 'ask' : 'bad'); // ask | busy | done | error | bad

  const confirm = async () => {
    setStatus('busy');
    try { await unsubscribe(token); setStatus('done'); }
    catch { setStatus('error'); }
  };

  const button = { padding: '14px 28px', border: 'none', fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: 11, letterSpacing: '0.14em', textTransform: 'uppercase', cursor: 'pointer' };
  const asking = status === 'ask' || status === 'busy' || status === 'error';

  return (
    <main style={{ minHeight: '100dvh', backgroundColor: '#fff', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 24, textAlign: 'center', boxSizing: 'border-box' }}>
      <h1 style={{ fontFamily: "'Clash Display', sans-serif", fontWeight: 600, fontSize: 26, letterSpacing: '0.04em', color: '#000', margin: '0 0 12px' }}>
        {asking ? 'Leave the list?' : status === 'done' ? "You're off the list." : "This link doesn't work."}
      </h1>
      <p role="status" style={{ fontFamily: "'Archivo', sans-serif", fontSize: 14, lineHeight: 1.6, color: status === 'error' ? '#be1826' : '#777', maxWidth: 340, margin: '0 0 28px' }}>
        {(status === 'ask' || status === 'busy') && "You'll stop getting see.Com new-drop emails."}
        {status === 'error' && "That didn't go through. Please try again."}
        {status === 'done' && 'No more new-drop emails from us. You can join again any time on our shop page.'}
        {status === 'bad' && 'Open the unsubscribe link from your latest see.Com email.'}
      </p>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
        {asking && (
          <button onClick={confirm} disabled={status === 'busy'} style={{ ...button, background: '#be1826', color: '#fff', opacity: status === 'busy' ? 0.6 : 1 }}>
            {status === 'busy' ? '...' : 'Unsubscribe'}
          </button>
        )}
        <button onClick={onLeave} style={{ ...button, background: asking ? '#f5f5f5' : '#000', color: asking ? '#000' : '#fff' }}>
          {asking ? 'Keep me on' : 'Go to the shop'}
        </button>
      </div>
    </main>
  );
}
