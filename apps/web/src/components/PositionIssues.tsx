import type { PositionIssue } from '../api/reconciliation'

const fmtQty = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 })

// What a mismatch most likely means, so the row says what to go and fix.
function likelyCause(issue: PositionIssue) {
  if (issue.ledger_quantity === 0) return 'No opening trade imported'
  if (issue.broker_quantity === 0) return 'Not held at the broker'
  return 'Quantities differ'
}

// Positions where the broker's file and the lot ledger disagree.
export default function PositionIssues({ issues }: { issues: PositionIssue[] }) {
  return (
    <table className="w-full">
      <thead>
        <tr className="border-b border-outline-variant">
          <th className="text-left py-2 pr-4 text-label-caps text-on-surface-variant uppercase">Symbol</th>
          <th className="text-right py-2 px-4 text-label-caps text-on-surface-variant uppercase">Broker</th>
          <th className="text-right py-2 px-4 text-label-caps text-on-surface-variant uppercase">Ledger</th>
          <th className="text-left py-2 pl-4 text-label-caps text-on-surface-variant uppercase">Likely Cause</th>
        </tr>
      </thead>
      <tbody>
        {issues.map((i) => (
          <tr key={i.holding_id} className="border-b border-outline-variant last:border-0">
            <td className="py-2 pr-4 text-body-md font-medium text-on-surface whitespace-nowrap">{i.symbol}</td>
            <td className="py-2 px-4 text-right text-data-tabular text-on-surface tabular-nums">{fmtQty(i.broker_quantity)}</td>
            <td className="py-2 px-4 text-right text-data-tabular text-on-surface tabular-nums">{fmtQty(i.ledger_quantity)}</td>
            <td className="py-2 pl-4 text-body-md text-on-surface-variant">{likelyCause(i)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
