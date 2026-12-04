// Dates shown to users, in Nigerian time: "6 Dec 2026, 3:00 pm".
const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});

function lagosDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(+date) ? '' : formatter.format(date);
}

module.exports = { lagosDateTime };
