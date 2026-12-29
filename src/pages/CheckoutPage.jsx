import { useState, useEffect, useRef } from 'react';
import { startCheckout, waitForOrder, checkOpenCheckout } from '../services/checkoutService';
import { useCurrency } from '../contexts/CurrencyContext';
import logoBadge from '../assets/badge.webp';

const SHIPPING_THRESHOLD = 100000;
const FLAT_SHIPPING      = 1; // just for our test order, goes back to 6500

const NG_STATES = [
  'Abia','Adamawa','Akwa Ibom','Anambra','Bauchi','Bayelsa','Benue','Borno',
  'Cross River','Delta','Ebonyi','Edo','Ekiti','Enugu','FCT (Abuja)','Gombe',
  'Imo','Jigawa','Kaduna','Kano','Katsina','Kebbi','Kogi','Kwara','Lagos',
  'Nasarawa','Niger','Ogun','Ondo','Osun','Oyo','Plateau','Rivers',
  'Sokoto','Taraba','Yobe','Zamfara',
];

// The on/off switch is CHECKOUT_OPEN in Supabase. This one only greys out the
// button: set VITE_CHECKOUT_PAUSED=true in Vercel and redeploy.
const CHECKOUT_PAUSED = import.meta.env.VITE_CHECKOUT_PAUSED === 'true';

export default function CheckoutPage({ cart = [], setCart, onNavigate }) {
  const [form, setForm] = useState({
    firstName: '', lastName: '', email: '',
    phone: '', address: '', city: '', state: '', landmark: '',
  });
  const [loading, setLoading]         = useState(false);
  const [error, setError]             = useState('');
  const [paystackReady, setPaystackReady]       = useState(false);
  const [confirming, setConfirming]   = useState(false);
  const [orderDone, setOrderDone]     = useState(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [isMobile, setIsMobile]       = useState(window.innerWidth < 768);
  const { formatPrice } = useCurrency();
  const errorBannerRef = useRef(null);
  const mobileBarRef   = useRef(null);
  const [mobileBarHeight, setMobileBarHeight] = useState(160);

  const subtotal = cart.reduce((s, i) => s + Math.round(i.price) * i.quantity, 0);
  const shipping = subtotal >= SHIPPING_THRESHOLD ? 0 : FLAT_SHIPPING;
  const total    = subtotal + shipping;
  const itemCount = cart.reduce((s, i) => s + i.quantity, 0);

  useEffect(() => {
    const handle = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', handle);
    return () => window.removeEventListener('resize', handle);
  }, []);

  // Keep the scrollable form's bottom padding in sync with the actual height
  // of the fixed mobile pay bar — it grows (error banner, provider notes)
  // and a hardcoded guess would eventually hide fields behind it again.
  useEffect(() => {
    if (!isMobile || !mobileBarRef.current) return;
    const el = mobileBarRef.current;
    const measure = () => setMobileBarHeight(el.offsetHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isMobile]);

  // Scroll the error into view whenever one appears — otherwise it can land
  // above the fold (or behind the mobile pay bar) and go unnoticed.
  useEffect(() => {
    if (error) errorBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [error]);

  // Load Paystack
  useEffect(() => {
    if (CHECKOUT_PAUSED) return;
    if (window.PaystackPop) { setPaystackReady(true); return; }
    const s = document.createElement('script');
    s.src = 'https://js.paystack.co/v2/inline.js';
    s.async = true;
    s.onload  = () => setPaystackReady(true);
    s.onerror = () => setError('Could not load payment system. Check your connection.');
    document.head.appendChild(s);
    return () => { try { document.head.removeChild(s); } catch { /* script already removed */ } };
  }, []);

  // If they paid earlier and the page was closed, show the order now.
  useEffect(() => {
    checkOpenCheckout().then(result => { if (result.status === 'paid') showResult(result); }).catch(() => {});
    // Only when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = (e) => setForm(f => ({ ...f, [e.target.name]: e.target.value }));

  const validate = () => {
    if (CHECKOUT_PAUSED) { setError('Checkout is paused for now. You have not been charged. Please check back soon.'); return false; }
    const required = [
      ['firstName', 'First name'], ['lastName', 'Last name'],
      ['email', 'Email'], ['phone', 'Phone number'],
      ['address', 'Delivery address'], ['city', 'City'], ['state', 'State'],
    ];
    for (const [key, label] of required) {
      if (!form[key].trim()) { setError(`${label} is required.`); return false; }
    }
    if (!form.email.includes('@')) { setError('Please enter a valid email address.'); return false; }
    setError('');
    return true;
  };

  const showResult = (result) => {
    switch (result.status) {
      case 'paid':
        setCart([]);
        setOrderDone(result.order);
        return;
      case 'waiting': case 'pending':
        setError(`We're still confirming your payment${result.reference ? ` (ref: ${result.reference})` : ''}. If you've paid, don't pay again. Your order will show in your bag once it's confirmed.`);
        return;
      case 'not_paid': case 'none':
        return;
      case 'unavailable':
        setError(`Not enough stock: ${result.items.map(i => `${i.name || 'An item'} (${i.size}, ${i.color})${i.available ? `, ${i.available} left` : ' is sold out or in someone else’s checkout'}`).join('; ')}. Please update your bag. You have not been charged.`);
        return;
      case 'total_changed':
        // Show the shop's current prices. Nothing happens until they tap Pay again.
        setCart(prev => prev.map(i => {
          const now = result.items.find(n => n.product_id === i.productId && n.size === i.size && n.color === i.color);
          return now ? { ...i, price: now.unit_price } : i;
        }));
        setError(`Prices have changed. Your new total is ${formatPrice(result.total)}. Tap Pay again if you're happy with it. You have not been charged.`);
        return;
      case 'problem': case 'mismatched': case 'duplicate': case 'refunded': case 'disputed':
        setError(`We received a payment that needs checking${result.reference ? ` (ref: ${result.reference})` : ''}. Please contact us with this reference. Don't pay again.`);
        return;
      case 'paused':
        setError('Checkout is paused for now. You have not been charged. Please check back soon.');
        return;
      case 'too_many':
        setError('Too many checkout attempts. Please wait a while and try again. You have not been charged.');
        return;
      case 'invalid':
        setError('Please check your delivery details and bag, then try again.');
        return;
      default:
        setError("We couldn't start your payment. Please try again in a moment. You have not been charged.");
    }
  };

  const handlePay = async () => {
    if (loading || !validate()) return;
    if (!paystackReady || !window.PaystackPop) {
      setError('Payment system still loading. Please wait a moment.');
      return;
    }
    setLoading(true);
    try {
      const result = await startCheckout({ form, cart, expectedTotal: total });
      if (result.status !== 'pay') {
        // An error here can mean an earlier payment couldn't be checked, so don't say "not charged".
        if (result.status === 'error') setError("We couldn't reach the shop. Please try again in a moment.");
        else showResult(result);
        setLoading(false);
        return;
      }
      new window.PaystackPop().resumeTransaction(result.accessCode, {
        onSuccess: () => confirm(waitForOrder),
        // They may have sent a bank transfer before closing the window.
        onCancel: () => confirm(checkOpenCheckout),
        onError: () => { setLoading(false); setError('The payment window could not open. Please try again.'); },
      });
    } catch {
      setLoading(false);
      setError("We couldn't reach the shop. Please try again in a moment.");
    }
  };

  const confirm = async (check) => {
    setConfirming(true);
    try { showResult(await check()); }
    catch { showResult({ status: 'waiting' }); }
    setConfirming(false);
    setLoading(false);
  };

  // ── Order success ────────────────────────────────────────────────────────
  if (orderDone) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#fff', display: 'flex', flexDirection: 'column' }}>
        <MobileHeader onNavigate={onNavigate} />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '48px 24px', textAlign: 'center', gap: '20px' }}>
          <div style={{ width: 60, height: 60, borderRadius: '50%', backgroundColor: '#dcfce7', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
              <path d="M5 13l4 4L19 7" stroke="#16a34a" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
          <div>
            <h1 style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '20px', letterSpacing: '0.06em', color: '#000', margin: '0 0 12px' }}>
              {orderDone.needs_attention ? 'PAYMENT RECEIVED' : 'ORDER CONFIRMED'}
            </h1>
            <p style={{ fontFamily: "'Archivo', sans-serif", fontSize: '14px', color: '#555', lineHeight: 1.7, margin: 0 }}>
              Thank you! Your order<br />
              <strong style={{ color: '#000', fontSize: '15px' }}>{orderDone.order_number}</strong><br />
              {orderDone.needs_attention
                ? "is paid for, but an item sold out before your payment reached us. We'll contact you about it."
                : "has been placed. We'll message you once it ships."}
            </p>
          </div>
          <button onClick={() => onNavigate?.('shop')} style={redBtnFull}>
            CONTINUE SHOPPING
          </button>
        </div>
      </div>
    );
  }

  // ── Empty cart ───────────────────────────────────────────────────────────
  if (cart.length === 0) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#fff', display: 'flex', flexDirection: 'column' }}>
        <MobileHeader onNavigate={onNavigate} />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '20px', padding: '40px 24px' }}>
          <p style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '12px', letterSpacing: '0.14em', color: '#bbb', textTransform: 'uppercase' }}>
            Your bag is empty
          </p>
          <button onClick={() => onNavigate?.('shop')} style={blackBtnFull}>SHOP NOW</button>
        </div>
      </div>
    );
  }

  // ── Checkout ─────────────────────────────────────────────────────────────
  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#fff', display: 'flex', flexDirection: 'column' }}>

      {/* Loading overlay */}
      {confirming && (
        <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 100000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ backgroundColor: '#fff', padding: '28px 40px', fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '12px', letterSpacing: '0.16em' }}>
            CONFIRMING PAYMENT...
          </div>
        </div>
      )}

      <MobileHeader onNavigate={onNavigate} />

      {/* Breadcrumb */}
      <div style={{ padding: '10px 20px', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center', gap: '8px' }}>
        <button onClick={() => onNavigate?.('cart')} style={{ fontFamily: "'Archivo', sans-serif", fontSize: '11px', letterSpacing: '0.08em', color: '#aaa', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
          Bag
        </button>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none"><path d="M9 18l6-6-6-6" stroke="#ccc" strokeWidth="1.5" strokeLinecap="round"/></svg>
        <span style={{ fontFamily: "'Archivo', sans-serif", fontSize: '11px', letterSpacing: '0.08em', color: '#000' }}>Checkout</span>
      </div>

      {/* ── MOBILE: collapsible summary at top ── */}
      {isMobile && (
        <div style={{ borderBottom: '1px solid #f0f0f0', backgroundColor: '#f9f9f9' }}>
          {/* Toggle row */}
          <button
            onClick={() => setSummaryOpen(v => !v)}
            style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 20px', background: 'none', border: 'none', cursor: 'pointer' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                <path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z" stroke="#be1826" strokeWidth="1.6" strokeLinejoin="round"/>
                <line x1="3" y1="6" x2="21" y2="6" stroke="#be1826" strokeWidth="1.6"/>
                <path d="M16 10a4 4 0 01-8 0" stroke="#be1826" strokeWidth="1.6" strokeLinecap="round"/>
              </svg>
              <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '12px', letterSpacing: '0.06em', color: '#be1826' }}>
                {summaryOpen ? 'Hide' : 'Show'} order summary ({itemCount} {itemCount === 1 ? 'item' : 'items'})
              </span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" style={{ transform: summaryOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }}>
                <path d="M6 9l6 6 6-6" stroke="#be1826" strokeWidth="1.8" strokeLinecap="round"/>
              </svg>
            </div>
            <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '15px', color: '#000' }}>
              {formatPrice(total)}
            </span>
          </button>

          {/* Expanded items */}
          {summaryOpen && (
            <div style={{ padding: '0 20px 16px' }}>
              {cart.map(item => (
                <div key={item.id} style={{ display: 'grid', gridTemplateColumns: '52px 1fr auto', gap: '12px', alignItems: 'center', padding: '10px 0', borderTop: '1px solid #eee' }}>
                  <div style={{ position: 'relative' }}>
                    <div style={{ width: 52, height: 62, backgroundColor: '#f0f0f0', backgroundImage: item.image ? `url(${item.image})` : 'none', backgroundSize: 'cover', backgroundPosition: 'center' }} />
                    {item.quantity > 1 && (
                      <span style={{ position: 'absolute', top: -6, right: -6, width: 18, height: 18, borderRadius: '50%', backgroundColor: '#000', color: '#fff', fontSize: '10px', fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        {item.quantity}
                      </span>
                    )}
                  </div>
                  <div>
                    <div style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 600, fontSize: '12px' }}>{item.name}</div>
                    <div style={{ fontFamily: "'Archivo', sans-serif", fontSize: '11px', color: '#aaa', marginTop: '3px' }}>
                      {[item.size, item.color].filter(Boolean).join(' / ')}
                    </div>
                  </div>
                  <div style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 600, fontSize: '12px' }}>
                    {formatPrice(item.price * item.quantity)}
                  </div>
                </div>
              ))}

              {/* Totals */}
              <div style={{ paddingTop: '12px', borderTop: '1px solid #eee', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <SummaryLine label="Subtotal" value={formatPrice(subtotal)} />
                <SummaryLine label="Shipping" value={shipping === 0 ? 'FREE' : formatPrice(shipping)} valueColor={shipping === 0 ? '#16a34a' : '#000'} />
                <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: '8px', borderTop: '1px solid #eee' }}>
                  <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '13px' }}>Total</span>
                  <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '16px' }}>{formatPrice(total)}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main layout */}
      <div style={{
        display: isMobile ? 'block' : 'grid',
        gridTemplateColumns: isMobile ? undefined : 'minmax(0,1fr) 360px',
        flex: 1,
        alignItems: 'start',
        paddingBottom: isMobile ? `${mobileBarHeight + 24}px` : '0', // space for sticky button
      }}>

        {/* ── Delivery form ── */}
        <div style={{ padding: isMobile ? '24px 20px' : '40px', borderRight: isMobile ? 'none' : '1px solid #f0f0f0' }}>
          <h2 style={sectionHead}>Delivery Details</h2>

          {error && (
            <div ref={errorBannerRef} style={{ padding: '12px 16px', backgroundColor: '#fff5f5', borderLeft: '3px solid #be1826', fontFamily: "'Archivo', sans-serif", fontSize: '13px', color: '#be1826', marginBottom: '20px', lineHeight: 1.5 }}>
              {error}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {/* Name row — stacks on mobile */}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '12px' }}>
              <Field label="First Name" name="firstName" value={form.firstName} onChange={set} />
              <Field label="Last Name"  name="lastName"  value={form.lastName}  onChange={set} />
            </div>

            <Field label="Email Address" name="email" type="email" value={form.email} onChange={set} />
            <Field label="Phone Number"  name="phone" type="tel"   value={form.phone} onChange={set} placeholder="08012345678" />
            <Field label="Delivery Address" name="address" value={form.address} onChange={set} placeholder="Street address, house / flat number" />

            {/* City + State — stacks on mobile */}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '12px' }}>
              <Field label="City / Town" name="city" value={form.city} onChange={set} />
              <div>
                <label style={labelStyle}>State</label>
                <select name="state" value={form.state} onChange={set} style={inputStyle}>
                  <option value="">Select state...</option>
                  {NG_STATES.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            </div>

            <Field label="Closest Landmark / Bus Stop (optional)" name="landmark" value={form.landmark} onChange={set} />
          </div>

          {/* Desktop: order summary + pay button inline */}
          {!isMobile && (
            <div style={{ marginTop: '32px' }}>
              <DesktopSummary cart={cart} subtotal={subtotal} shipping={shipping} total={total} />
              <PolicyAcceptance onNavigate={onNavigate} />
              <PayButton onPay={handlePay} loading={loading} total={total} />
              <PaystackBadge />
            </div>
          )}
        </div>

        {/* ── Desktop right column: order details ── */}
        {!isMobile && (
          <div style={{ padding: '40px', position: 'sticky', top: 0 }}>
            <h2 style={sectionHead}>Order Summary</h2>
            {cart.map(item => (
              <div key={item.id} style={{ display: 'grid', gridTemplateColumns: '56px 1fr auto', gap: '14px', alignItems: 'center', padding: '12px 0', borderBottom: '1px solid #f5f5f5' }}>
                <div style={{ position: 'relative' }}>
                  <div style={{ width: 56, height: 66, backgroundColor: '#f5f5f5', backgroundImage: item.image ? `url(${item.image})` : 'none', backgroundSize: 'cover', backgroundPosition: 'center' }} />
                  {item.quantity > 1 && (
                    <span style={{ position: 'absolute', top: -6, right: -6, width: 18, height: 18, borderRadius: '50%', backgroundColor: '#000', color: '#fff', fontSize: '10px', fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      {item.quantity}
                    </span>
                  )}
                </div>
                <div>
                  <div style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 600, fontSize: '13px' }}>{item.name}</div>
                  <div style={{ fontFamily: "'Archivo', sans-serif", fontSize: '11px', color: '#aaa', marginTop: '4px' }}>
                    {[item.size, item.color].filter(Boolean).join(' / ')}
                  </div>
                </div>
                <div style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 600, fontSize: '13px' }}>
                  {formatPrice(item.price * item.quantity)}
                </div>
              </div>
            ))}
            <div style={{ marginTop: '20px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <SummaryLine label="Subtotal" value={formatPrice(subtotal)} />
              <SummaryLine label="Shipping" value={shipping === 0 ? 'FREE' : formatPrice(shipping)} valueColor={shipping === 0 ? '#16a34a' : '#000'} />
              {shipping > 0 && (
                <p style={{ fontFamily: "'Archivo', sans-serif", fontSize: '11px', color: '#aaa', margin: '0', lineHeight: 1.5 }}>
                  Add {formatPrice(SHIPPING_THRESHOLD - subtotal)} more for <span style={{ color: '#16a34a', fontWeight: 600 }}>free delivery</span>
                </p>
              )}
            </div>
            <div style={{ height: 1, backgroundColor: '#f0f0f0', margin: '16px 0' }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '13px', letterSpacing: '0.1em' }}>TOTAL</span>
              <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '22px' }}>{formatPrice(total)}</span>
            </div>
          </div>
        )}
      </div>

      {/* ── Mobile: sticky bottom pay bar ── */}
      {isMobile && (
        <div ref={mobileBarRef} style={{ position: 'fixed', bottom: 0, left: '36px', right: 0, backgroundColor: '#fff', borderTop: '1px solid #f0f0f0', padding: '12px 20px 20px', zIndex: 100 }}>
          {error && (
            <div style={{ padding: '10px 14px', backgroundColor: '#fff5f5', borderLeft: '3px solid #be1826', fontFamily: "'Archivo', sans-serif", fontSize: '12px', color: '#be1826', marginBottom: '10px', lineHeight: 1.4 }}>
              {error}
            </div>
          )}
          <PolicyAcceptance onNavigate={onNavigate} />
          <PayButton onPay={handlePay} loading={loading} total={total} />
          <PaystackBadge />
        </div>
      )}
    </div>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function MobileHeader({ onNavigate }) {
  return (
    <div style={{ padding: '16px 20px', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
      <button
        onClick={() => onNavigate?.('home')}
        style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '17px', letterSpacing: '0.08em', color: '#000', background: 'none', border: 'none', cursor: 'pointer' }}
      >
        See.Com
      </button>

      {/* Recycle badge */}
      <img
        src={logoBadge}
        alt="Recycle — SEE.COM"
        style={{
          position: 'absolute',
          right: '20px',
          top: '50%',
          transform: 'translateY(-50%)',
          width: '44px',
          height: '44px',
          objectFit: 'cover',
          borderRadius: '4px',
        }}
      />
    </div>
  );
}

function Field({ label, name, value, onChange, type = 'text', placeholder }) {
  return (
    <div>
      <label style={labelStyle}>{label}</label>
      <input
        type={type} name={name} value={value}
        onChange={onChange} placeholder={placeholder}
        style={inputStyle}
        onFocus={e => (e.target.style.borderColor = '#000')}
        onBlur={e  => (e.target.style.borderColor = '#e0e0e0')}
      />
    </div>
  );
}

function SummaryLine({ label, value, valueColor = '#000' }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <span style={{ fontFamily: "'Archivo', sans-serif", fontSize: '12px', letterSpacing: '0.06em', color: '#888', textTransform: 'uppercase' }}>{label}</span>
      <span style={{ fontFamily: "'Archivo', sans-serif", fontSize: '13px', color: valueColor, fontWeight: 500 }}>{value}</span>
    </div>
  );
}

function DesktopSummary({ subtotal, shipping, total }) {
  const { formatPrice } = useCurrency();
  return (
    <div style={{ padding: '16px', backgroundColor: '#f9f9f9', marginBottom: '16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <SummaryLine label="Subtotal" value={formatPrice(subtotal)} />
      <SummaryLine label="Shipping" value={shipping === 0 ? 'FREE' : formatPrice(shipping)} valueColor={shipping === 0 ? '#16a34a' : '#000'} />
      <div style={{ height: 1, backgroundColor: '#e8e8e8', margin: '4px 0' }} />
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '12px', letterSpacing: '0.1em' }}>TOTAL</span>
        <span style={{ fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '16px' }}>{formatPrice(total)}</span>
      </div>
    </div>
  );
}

function PayButton({ onPay, loading, total }) {
  const { formatPrice } = useCurrency();
  return (
    <button
      onClick={onPay}
      disabled={loading || CHECKOUT_PAUSED}
      style={{
        width: '100%', padding: '16px',
        background: loading ? '#888' : '#be1826',
        color: '#fff', border: 'none',
        fontFamily: "'Space Grotesk', sans-serif",
        fontWeight: 700, fontSize: '13px', letterSpacing: '0.18em',
        cursor: loading ? 'default' : 'pointer',
        transition: 'background 0.2s',
        minHeight: '52px',
      }}
    >
      {CHECKOUT_PAUSED ? 'CHECKOUT PAUSED' : loading ? 'PROCESSING...' : `PAY ${formatPrice(total)}`}
    </button>
  );
}

function PolicyAcceptance({ onNavigate }) {
  const linkStyle = { color: '#666', textDecoration: 'underline', textUnderlineOffset: '2px', cursor: 'pointer' };
  return (
    <p style={{ fontFamily: "'Archivo', sans-serif", fontSize: '10px', color: '#999', letterSpacing: '0.02em', lineHeight: 1.6, textAlign: 'center', margin: '0 0 10px' }}>
      By paying, you agree to the{' '}
      <a onClick={() => onNavigate?.('terms')} style={linkStyle}>Terms & Conditions</a>,{' '}
      <a onClick={() => onNavigate?.('terms')} style={linkStyle}>Shipping Policy</a>,{' '}
      <a onClick={() => onNavigate?.('no-return')} style={linkStyle}>No-Return Policy</a>, and{' '}
      <a onClick={() => onNavigate?.('privacy')} style={linkStyle}>Privacy Policy</a>.
    </p>
  );
}

function PaystackBadge() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginTop: '10px' }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
        <path d="M12 2L3 7v5c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V7l-9-5z" stroke="#ccc" strokeWidth="1.5" strokeLinejoin="round"/>
      </svg>
      <span style={{ fontFamily: "'Archivo', sans-serif", fontSize: '10px', letterSpacing: '0.06em', color: '#ccc', textTransform: 'uppercase' }}>
        Card or bank transfer · Secured by Paystack
      </span>
    </div>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────
const sectionHead  = { fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '13px', letterSpacing: '0.12em', color: '#000', margin: '0 0 20px', textTransform: 'uppercase' };
const labelStyle   = { display: 'block', fontFamily: "'Archivo', sans-serif", fontSize: '10px', letterSpacing: '0.1em', color: '#aaa', textTransform: 'uppercase', marginBottom: '7px' };
const inputStyle   = { width: '100%', padding: '13px 14px', border: '1px solid #e0e0e0', fontFamily: "'Archivo', sans-serif", fontSize: '15px', color: '#000', outline: 'none', boxSizing: 'border-box', transition: 'border-color 0.2s', borderRadius: 0, backgroundColor: '#fff', WebkitAppearance: 'none', minHeight: '48px' };
const redBtnFull   = { width: '100%', maxWidth: '320px', padding: '15px', background: '#be1826', color: '#fff', border: 'none', fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '12px', letterSpacing: '0.16em', cursor: 'pointer', minHeight: '52px' };
const blackBtnFull = { width: '100%', maxWidth: '320px', padding: '15px', background: '#000', color: '#fff', border: 'none', fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: '12px', letterSpacing: '0.16em', cursor: 'pointer', minHeight: '52px' };
