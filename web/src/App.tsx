import { useRef, useState, type FormEvent } from 'react';
import { getStock, issueStock, receiveStock, type ApiResult, type IssueResult, type Stock } from './api';

type Notice = { kind: 'ok' | 'error'; text: string } | null;

export function App() {
  const [tenant, setTenant] = useState('shop-a');
  const [itemId, setItemId] = useState('PARA-500');
  const [stock, setStock] = useState<Stock | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [lastIssue, setLastIssue] = useState<IssueResult | null>(null);
  const [busy, setBusy] = useState(false);

  const [issueQty, setIssueQty] = useState('1');
  const [lotNo, setLotNo] = useState('L1');
  const [expiry, setExpiry] = useState('2028-12-31');
  const [receiveQty, setReceiveQty] = useState('10');

  // One Idempotency-Key per "attempt". If the network fails, the user clicks again and
  // the SAME key is sent, so the server cannot deduct twice. After any real HTTP answer
  // the key is cleared, so the next click is a new request.
  const issueKey = useRef<string | null>(null);
  const receiveKey = useRef<string | null>(null);

  async function refresh() {
    const res = await getStock(tenant, itemId);
    if (res.ok) {
      setStock(res.data);
    } else {
      setStock(null);
      if (res.status !== 404) setNotice({ kind: 'error', text: res.error.message ?? 'Request failed' });
    }
    return res;
  }

  // Runs an API call with shared handling for loading state and network errors.
  async function run<T>(call: () => Promise<ApiResult<T>>, clearKey: () => void): Promise<ApiResult<T> | null> {
    setBusy(true);
    setNotice(null);
    try {
      const res = await call();
      clearKey(); // got an answer from the server, so the next click is a new request
      return res;
    } catch {
      setNotice({
        kind: 'error',
        text: 'Network error. Click again to retry; the same Idempotency-Key is reused, so stock cannot be deducted twice.',
      });
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function onLoad(e: FormEvent) {
    e.preventDefault();
    setLastIssue(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await refresh();
      if (!res.ok && res.status === 404) {
        setNotice({ kind: 'error', text: `Item "${itemId}" not found for tenant "${tenant}".` });
      }
    } catch {
      setNotice({ kind: 'error', text: 'Cannot reach the API. Is it running on port 3000?' });
    } finally {
      setBusy(false);
    }
  }

  async function onIssue(e: FormEvent) {
    e.preventDefault();
    issueKey.current ??= crypto.randomUUID();
    const res = await run(
      () => issueStock(tenant, itemId, Number(issueQty), issueKey.current!),
      () => (issueKey.current = null),
    );
    if (!res) return;
    if (res.ok) {
      setLastIssue(res.data);
      setNotice({
        kind: 'ok',
        text: res.replayed ? 'Same request replayed: nothing was deducted again.' : `Issued ${res.data.qty}.`,
      });
      await refresh();
    } else if (res.error.error === 'insufficient_stock') {
      setLastIssue(null);
      setNotice({
        kind: 'error',
        text: `Not enough stock: requested ${String(res.error.requested)}, available ${String(res.error.available)}. Nothing was deducted.`,
      });
    } else {
      setLastIssue(null);
      setNotice({ kind: 'error', text: res.error.message ?? 'Request failed' });
    }
  }

  async function onReceive(e: FormEvent) {
    e.preventDefault();
    receiveKey.current ??= crypto.randomUUID();
    const res = await run(
      () => receiveStock(tenant, itemId, lotNo, expiry, Number(receiveQty), receiveKey.current!),
      () => (receiveKey.current = null),
    );
    if (!res) return;
    if (res.ok) {
      setLastIssue(null);
      setNotice({ kind: 'ok', text: `Received ${receiveQty} into lot ${lotNo}.` });
      await refresh();
    } else {
      setNotice({ kind: 'error', text: res.error.message ?? 'Request failed' });
    }
  }

  return (
    <main>
      <h1>Mini Stock Ledger</h1>

      <form className="row toolbar" onSubmit={onLoad}>
        <label>
          Tenant (X-Tenant-Id)
          <input value={tenant} onChange={(e) => setTenant(e.target.value)} required />
        </label>
        <label>
          Item
          <input value={itemId} onChange={(e) => setItemId(e.target.value)} required />
        </label>
        <button disabled={busy}>Load stock</button>
      </form>

      {notice && <p className={`notice ${notice.kind}`}>{notice.text}</p>}

      <section>
        <h2>Stock balance</h2>
        {stock ? (
          <>
            <p>
              Total <strong>{stock.total_qty}</strong> · available (not expired){' '}
              <strong>{stock.available_qty}</strong>
            </p>
            {stock.lots.length === 0 ? (
              <p className="muted">No stock in any lot.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Lot</th>
                    <th>Expiry</th>
                    <th className="num">Qty</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {stock.lots.map((l) => (
                    <tr key={l.lot_no} className={l.expired ? 'expired' : ''}>
                      <td>{l.lot_no}</td>
                      <td>{l.expiry_date}</td>
                      <td className="num">{l.qty}</td>
                      <td>{l.expired ? 'expired' : 'ok'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="muted">Lots are listed in FEFO order: the earliest expiry is issued first.</p>
          </>
        ) : (
          <p className="muted">Press "Load stock", or receive stock below to create the item.</p>
        )}
      </section>

      <section>
        <h2>Issue stock</h2>
        <form className="row" onSubmit={onIssue}>
          <label>
            Quantity
            <input type="number" min={1} step={1} value={issueQty} onChange={(e) => setIssueQty(e.target.value)} required />
          </label>
          <button disabled={busy}>Issue</button>
        </form>
        {lastIssue && (
          <>
            <p>The system picked these lots:</p>
            <ul>
              {lastIssue.allocations.map((a) => (
                <li key={a.lot_no}>
                  {a.qty} from lot <strong>{a.lot_no}</strong> (expires {a.expiry_date})
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section>
        <h2>Receive stock</h2>
        <form className="row" onSubmit={onReceive}>
          <label>
            Lot no.
            <input value={lotNo} onChange={(e) => setLotNo(e.target.value)} required />
          </label>
          <label>
            Expiry date
            <input type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} required />
          </label>
          <label>
            Quantity
            <input type="number" min={1} step={1} value={receiveQty} onChange={(e) => setReceiveQty(e.target.value)} required />
          </label>
          <button disabled={busy}>Receive</button>
        </form>
      </section>
    </main>
  );
}
