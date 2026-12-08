const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  month: "2-digit",
});

export function formatObservabilityTime(value: string): string {
  return dateTimeFormatter.format(new Date(value));
}
