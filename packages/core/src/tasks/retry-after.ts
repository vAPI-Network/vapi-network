const weekday = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const longWeekday = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
const month = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const time = "[0-9]{2}:[0-9]{2}:[0-9]{2}";
const httpDate = new RegExp(
  `^(?:${weekday}, [0-9]{2} ${month} [0-9]{4} ${time} GMT|` +
    `${longWeekday}, [0-9]{2}-${month}-[0-9]{2} ${time} GMT|` +
    `${weekday} ${month} (?: [0-9]|[0-9]{2}) ${time} [0-9]{4})$`,
  "u",
);

/** Exposes an HTTP retry delay without passing through arbitrary server text. */
export function safeTaskRetryAfter(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const header = value.trim();
  if (/^[0-9]+$/u.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? String(seconds) : undefined;
  }
  return httpDate.test(header) && Number.isFinite(Date.parse(header)) ? header : undefined;
}
