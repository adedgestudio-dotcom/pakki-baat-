import { formatReportMoney, reportEntryColumns, reportSummaryCards, type ReportFilter, type ReportEntry } from "@/lib/reports";
import { reportTypeLabels } from "@/lib/reports-ui";

type Props = {
  filter: ReportFilter;
  rows: ReportEntry[];
  summary: { sales: number; payments: number; periodBalance: number; outstanding: number };
  expenseCards: [string, number][];
  incomplete: boolean;
  warnings: string[];
  pending: boolean;
  ledgerEnabled: boolean;
};

// Presentation only. Receives exactly the same applied selection and values as the screen/CSV.
export default function ReportsPrintDocument({ filter, rows, summary, expenseCards, incomplete, warnings, pending }: Props) {
  const columns = reportEntryColumns(filter.kind);
  return <section className="reports-print-document" data-reports-print-root="true" aria-label="Printable financial report">
    <header className="reports-print-heading">
      <p className="reports-print-brand">Pakki Baat</p>
      <h1>Reports</h1>
    </header>
    <dl className="reports-print-filters">
      <div><dt>From</dt><dd>{filter.from || "All dates"}</dd></div>
      <div><dt>To</dt><dd>{filter.to || "All dates"}</dd></div>
      <div><dt>Customer or amount</dt><dd>{filter.search || "All"}</dd></div>
      <div><dt>Entries</dt><dd>{reportTypeLabels[filter.kind] || filter.kind}</dd></div>
      <div><dt>Sort</dt><dd>{filter.sort} · {filter.descending ? "descending" : "ascending"}</dd></div>
    </dl>
    <div className="reports-print-summary">
      {[...reportSummaryCards(filter.kind, summary), ...expenseCards].map(([label, value], index) =>
        <div key={String(label)}><span>{label}</span><strong>{incomplete && index < 2 ? "Needs reconciliation" : formatReportMoney(Number(value))}</strong></div>
      )}
    </div>
    {pending && <p className="reports-print-warning">Workspace changes are awaiting cloud acknowledgement. Ledger figures reflect loaded server history; Overall Outstanding includes local changes.</p>}
    {warnings.map(warning => <p className="reports-print-warning" key={warning}>{warning}</p>)}
    <p className="reports-print-explanation">Dates are inclusive. Sales, received and pending use the filtered entries. Expenses use the date range only; net profit is filtered received minus expenses.</p>
    <table>
      <caption>Entries ({rows.length})</caption>
      <colgroup><col className="print-date" /><col className="print-customer" /><col className="print-details" /><col className="print-money" />{columns.received && <col className="print-money" />}{columns.pending && <col className="print-money" />}</colgroup>
      <thead><tr><th scope="col">Date</th><th scope="col">Customer</th><th scope="col">Work</th><th scope="col">Total</th>{columns.received && <th scope="col">Received</th>}{columns.pending && <th scope="col">Pending</th>}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td>{row.day}</td>
        <td>{row.customer}</td><td>{row.work}</td><td>{formatReportMoney(row.totalPaise)}</td>{columns.received && <td>{formatReportMoney(row.receivedPaise)}</td>}{columns.pending && <td>{formatReportMoney(row.pendingPaise)}</td>}
      </tr>)}</tbody>
    </table>
    {!rows.length && <p>No entries match the applied filters.</p>}
  </section>;
}
