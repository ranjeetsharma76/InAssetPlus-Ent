export function TableSkeletonRows({ columns }: { columns: number }) {
  return Array.from({ length: 8 }, (_, row) => (
    <tr key={row} className="ap-table-skeleton-row" aria-hidden="true">
      {Array.from({ length: columns }, (_, column) => (
        <td key={column} className="px-3">
          <span className="ap-table-skeleton-cell" />
        </td>
      ))}
    </tr>
  ));
}

export function TableLoadingPlaceholder({ label }: { label: string }) {
  return (
    <div className="ap-table-scroll ap-surface rounded-lg border" role="status">
      <div className="ap-table-toolbar flex items-center border-b ap-divider px-3 text-xs ap-text-muted">
        {label}
      </div>
      <table className="w-full" aria-hidden="true">
        <tbody>
          <TableSkeletonRows columns={4} />
        </tbody>
      </table>
    </div>
  );
}
