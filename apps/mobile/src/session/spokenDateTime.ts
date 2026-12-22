const formatters = new Map<string, Intl.DateTimeFormat>();

export function spokenDateTime(timestamp: number, language: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  let formatter = formatters.get(language);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(language, formatter);
  }
  return formatter.format(date);
}
