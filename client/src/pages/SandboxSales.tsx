import type { SandboxSalesReport } from '../types';
import { Badge, Empty, Metric, Notice, Panel, feeRate, money } from '../components/UI';

const feeLabels = {
  not_requested: 'Not requested', awaiting_payment: 'Awaiting payment', pending: 'Collection pending',
  collected: 'Collected', review_required: 'Review required',
};
const orderLabels = {
  not_created: 'Not created', pending: 'Write pending', created: 'TEST order created', review_required: 'Review required',
};
const amount = (value: string | null) => value === null ? 'Not verified' : money(value);

export function SandboxSalesPanel({ report }: { report: SandboxSalesReport | null | undefined }) {
  if (report?.environment !== 'sandbox' || report.currencyCode !== 'USD') return null;
  const { summary, items } = report;
  return <Panel title="Sandbox sales & collected fees">
    <div className="stack">
      <Notice>Fake-money sandbox evidence only. Separate from live revenue, production fee progress and MRR. Collected fees are not spendable provider balance. Viewing this report does not refresh provider evidence or process payments.</Notice>
      <div className="metrics compact">
        <Metric label="Sandbox captured gross" value={money(summary.capturedGrossMinor)} note={`${summary.capturedCount} verified sandbox payment${summary.capturedCount === 1 ? '' : 's'}`} />
        <Metric label="Sandbox Mulch fees collected" value={money(summary.collectedFeeMinor)} note={`Requested on captured payments: ${money(summary.expectedFeeMinor)}`} />
        <Metric label="Shopify TEST orders" value={summary.testOrderCount} note="Creation proof, not fulfillment proof" />
        <Metric label="Needs review" value={summary.reviewCount} note={`${summary.pendingCount} payment preparation${summary.pendingCount === 1 ? '' : 's'} not captured`} />
      </div>
      <p className="muted">Period: {report.period}. Stored evidence snapshot: {report.generatedAt}. No customer details or buyer checkout links are exposed.</p>
      {summary.reviewCount > 0 && <Notice error>Some stored payment, fee or TEST-order evidence needs review. Missing or mismatched proof is not counted as a successful order.</Notice>}
      {!items.length ? <Empty title="No merchant-child sandbox sales in this period">New sandbox cart preparations and their verified payment, application-fee and Shopify TEST-order outcomes will appear here. Earlier parent-account test purchases are kept separate.</Empty> : <div className="table-scroll"><table>
        <thead><tr><th>Sandbox reference</th><th>Payment evidence</th><th>Payment gross</th><th>Mulch fee requested</th><th>Mulch fee collected</th><th>Shopify TEST order</th></tr></thead>
        <tbody>{items.map(item => <tr key={item.id}>
          <td>{item.id}<br /><span className="muted">{item.createdAt}</span></td>
          <td><Badge tone={item.paidAt ? 'good' : 'warn'}>{item.paidAt ? 'Capture verified' : 'Not captured'}</Badge><br />{item.paymentId ?? 'No verified payment'}<br /><span className="muted">{item.paidAt ?? 'No verified paid timestamp'}</span></td>
          <td>{amount(item.grossMinor)}{!item.paidAt && item.grossMinor !== null && <p className="muted">Reserved quote, not captured</p>}</td>
          <td>{amount(item.expectedFeeMinor)}{item.basisPoints !== null && <p className="muted">{feeRate(item.basisPoints)}</p>}</td>
          <td>{amount(item.collectedFeeMinor)}<br /><Badge tone={item.feeStatus === 'collected' ? 'good' : 'warn'}>{feeLabels[item.feeStatus] ?? 'Not verified'}</Badge></td>
          <td><Badge tone={item.orderStatus === 'created' ? 'good' : 'warn'}>{orderLabels[item.orderStatus] ?? 'Not verified'}</Badge><br />{item.shopifyOrderName ?? item.shopifyOrderId ?? 'No verified TEST order'}{item.shopifyOrderName && item.shopifyOrderId && <p className="muted">{item.shopifyOrderId}</p>}<p className="muted">Fulfillment not verified by this report</p></td>
        </tr>)}</tbody>
      </table></div>}
      {report.hasMore && <Notice>Showing the newest 100 records. Summary totals cover every eligible record in this period, not just these rows.</Notice>}
    </div>
  </Panel>;
}
