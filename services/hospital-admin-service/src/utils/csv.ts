function csvCell(value: string): string {
  const safe = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function serializeCsv(rows: readonly (readonly string[])[]): string {
  const csv = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  return '\uFEFF' + csv + '\r\n';
}
