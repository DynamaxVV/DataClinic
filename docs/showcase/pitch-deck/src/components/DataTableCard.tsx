import React from 'react';

export interface TableColumn {
  key: string;
  label: string;
  mono?: boolean;
  align?: 'left' | 'right';
}

export interface TableRowData {
  id: string;
  portId?: string;
  cells: Record<
    string,
    {
      text: string;
      tone?: 'default' | 'danger' | 'warn' | 'ok' | 'info' | 'strike';
      mono?: boolean;
    }
  >;
  rowTone?: 'none' | 'danger' | 'warn' | 'ok' | 'info';
  dimmed?: boolean;
  traceGroup?: string;
}

interface DataTableCardProps {
  title: string;
  meta: string;
  icon?: React.ReactNode;
  columns: TableColumn[];
  rows: TableRowData[];
  panelTone?: 'none' | 'danger' | 'ok' | 'warn' | 'info';
  panelPortId?: string;
  activeTrace?: string | null;
  onHoverTrace?: (group: string | null) => void;
  footer?: React.ReactNode;
}

export const DataTableCard: React.FC<DataTableCardProps> = ({
  title,
  meta,
  icon,
  columns,
  rows,
  panelTone = 'none',
  panelPortId,
  activeTrace,
  onHoverTrace,
  footer,
}) => {
  const toneClass = panelTone !== 'none' ? `tone-${panelTone}` : '';

  return (
    <div className={`panel ${toneClass}`} data-port={panelPortId}>
      <div className="panel-head">
        <div className="panel-head-title">
          {icon}
          <span>{title}</span>
        </div>
        <span className="panel-head-meta">{meta}</span>
      </div>
      <table className="data-table">
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} style={{ textAlign: col.align ?? 'left' }}>
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const isTraced = Boolean(activeTrace && row.traceGroup === activeTrace);
            const rowClass = [
              'data-row',
              row.traceGroup ? 'interactive' : '',
              row.dimmed && !isTraced ? 'dimmed' : '',
              row.rowTone && row.rowTone !== 'none' ? `tone-${row.rowTone}` : '',
              isTraced ? 'traced' : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <tr
                key={row.id}
                className={rowClass}
                data-port={row.portId}
                onMouseEnter={() => row.traceGroup && onHoverTrace?.(row.traceGroup)}
                onMouseLeave={() => row.traceGroup && onHoverTrace?.(null)}
              >
                {columns.map((col) => {
                  const cell = row.cells[col.key];
                  const cellClasses = [
                    col.mono || cell?.mono ? 'cell-mono' : '',
                    cell?.tone && cell.tone !== 'default' ? `cell-${cell.tone}` : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <td key={col.key} className={cellClasses} style={{ textAlign: col.align ?? 'left' }}>
                      {cell?.text ?? ''}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      {footer}
    </div>
  );
};
