'use strict';

// NSE / BSE session calendar & timings (reflecting SEBI timings effective Dec 7, 2026):
//   - Equity continuous trading: 09:15 - 15:30 IST
//   - Closing Auction Session (CAS): 15:30 - 15:40 IST
//   - Equity derivatives close: 15:45 IST (expiring index series stop at 15:30 IST)

const SESSION = {
  preOpenStartMin:        9 * 60,       // 09:00 IST
  continuousStartMin:     9 * 60 + 15,  // 09:15 IST
  continuousEndMin:      15 * 60 + 30,  // 15:30 IST
  closingAuctionEndMin:  15 * 60 + 40,  // 15:40 IST
  derivativesEndMin:     15 * 60 + 45,  // 15:45 IST
};

// Fixed / published NSE equity trading holidays (IST YYYY-MM-DD).
// Note: Diwali Muhurat special session is not listed here; non-trading weekdays are skipped.
const NSE_HOLIDAYS = new Set([
  '2026-01-26', // Republic Day
  '2026-03-03', // Holi
  '2026-03-26', // Shri Ram Navami
  '2026-03-31', // Shri Mahavir Jayanti
  '2026-04-03', // Good Friday
  '2026-04-14', // Dr. Baba Saheb Ambedkar Jayanti
  '2026-05-01', // Maharashtra Day
  '2026-05-28', // Bakri Id
  '2026-06-26', // Muharram
  '2026-09-14', // Ganesh Chaturthi
  '2026-10-02', // Mahatma Gandhi Jayanti
  '2026-10-20', // Dussehra
  '2026-11-10', // Diwali Balipratipada
  '2026-11-24', // Prakash Gurpurb Sri Guru Nanak Dev
  '2026-12-25', // Christmas
]);

function getIstParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = parseInt(parts.hour, 10) % 24;
  const minute = parseInt(parts.minute, 10);
  const mins = hour * 60 + minute;
  const isWeekend = parts.weekday === 'Sat' || parts.weekday === 'Sun';
  return { dateStr, weekday: parts.weekday, hour, minute, mins, isWeekend };
}

function isMarketHoliday(dateStr) {
  return NSE_HOLIDAYS.has(dateStr);
}

function getSessionState(date = new Date()) {
  const ist = getIstParts(date);
  const holiday = isMarketHoliday(ist.dateStr);
  const isTradingDay = !ist.isWeekend && !holiday;
  if (!isTradingDay) {
    return { ...ist, isTradingDay: false, holiday, phase: 'CLOSED', isLiveWindow: false };
  }
  const m = ist.mins;
  let phase = 'CLOSED';
  if (m >= SESSION.preOpenStartMin && m < SESSION.continuousStartMin) phase = 'PRE_OPEN';
  else if (m >= SESSION.continuousStartMin && m < SESSION.continuousEndMin) phase = 'CONTINUOUS';
  else if (m >= SESSION.continuousEndMin && m <= SESSION.closingAuctionEndMin) phase = 'CLOSING_AUCTION';
  else if (m > SESSION.closingAuctionEndMin) phase = 'POST_CLOSE';

  return {
    ...ist,
    isTradingDay: true,
    holiday: false,
    phase,
    isLiveWindow: phase === 'CONTINUOUS' || phase === 'CLOSING_AUCTION',
  };
}

module.exports = { SESSION, NSE_HOLIDAYS, getIstParts, isMarketHoliday, getSessionState };
