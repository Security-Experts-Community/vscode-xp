import moment from 'moment';

export class DateHelper {
  public static dateToString(date: Date): string {
    const dayNumber = date.getDate();
    const dayString = String(dayNumber).padStart(2, '0');

    const monthNumber = date.getMonth() + 1;
    const monthString = String(monthNumber).padStart(2, '0');
    return `${dayString}.${monthString}.${date.getFullYear()}`;
  }

  public static parseDate(dateString: string): Date {
    if (!dateString || dateString.length == 0) {
      throw new Error('Передана пустая строка, которая не может быть разобрана');
    }

    // A local calendar date: "YYYY-MM-DD" is parsed as UTC midnight, which dateToString (local)
    // renders one day earlier west of UTC, so each metainfo save shifted Created/Updated back.
    const match = /^\s*(\d{2})\.(\d{2})\.(\d{4})\s*$/.exec(dateString);
    if (match) return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
    return new Date(dateString);
  }

  public static formatDuration(start: moment.Moment, end: moment.Moment): string {
    const ms = end.diff(start);
    // HH wraps at 24 h; long runs (full KB checks) must not show 25 h as 01:00:00.
    const hours = Math.floor(ms / 3600000);
    return String(hours).padStart(2, '0') + moment.utc(ms).format(':mm:ss');
  }
}
