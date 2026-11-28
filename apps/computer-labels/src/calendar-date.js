// 入库日期统一按门店所在的上海时区取当天，避免主机时区差异导致日期错一天。
const calendarDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

export function todayCalendarDate() {
  const parts = Object.fromEntries(
    calendarDateFormatter.formatToParts(new Date())
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function disableFutureCalendarDate(date) {
  return date.getTime() > Date.now();
}
