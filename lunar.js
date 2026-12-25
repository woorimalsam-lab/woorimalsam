// 한국 음력 ↔ 양력 변환 (음력 2026~2050년)
// [설날(양력), 윤달(없으면 0), 달 길이] — 달 길이는 1월부터 차례로 0=29일, 1=30일이고 윤달은 그 달 바로 뒤에 들어간다.
// 중국 음력과는 설날이 하루 다른 해가 있으므로(2027·2028년 등) 한국 음력 자료만 쓸 것.
const YEARS = {
  2026: ["2026-02-17", 0, "101001010111"],
  2027: ["2027-02-07", 0, "010100100111"],
  2028: ["2028-01-27", 5, "0110100100110"],
  2029: ["2029-02-13", 0, "110110010011"],
  2030: ["2030-02-03", 0, "010110101010"],
  2031: ["2031-01-23", 3, "1010101101010"],
  2032: ["2032-02-11", 0, "100101101101"],
  2033: ["2033-01-31", 11, "0100101011101"],
  2034: ["2034-02-19", 0, "010010101110"],
  2035: ["2035-02-08", 0, "101001001101"],
  2036: ["2036-01-28", 6, "1101001001101"],
  2037: ["2037-02-15", 0, "110100100101"],
  2038: ["2038-02-04", 0, "110101010010"],
  2039: ["2039-01-24", 5, "1101101010100"],
  2040: ["2040-02-12", 0, "101101101010"],
  2041: ["2041-02-01", 0, "100101101101"],
  2042: ["2042-01-22", 2, "0100101011011"],
  2043: ["2043-02-10", 0, "010010011011"],
  2044: ["2044-01-30", 7, "1010010010111"],
  2045: ["2045-02-17", 0, "101001001011"],
  2046: ["2046-02-06", 0, "101100100101"],
  2047: ["2047-01-26", 5, "1011010100101"],
  2048: ["2048-02-14", 0, "011011010100"],
  2049: ["2049-02-02", 0, "101011011010"],
  2050: ["2050-01-23", 3, "1001010110110"],
};
export const LUNAR_FIRST = 2026;
export const LUNAR_LAST = 2050;
export const LUNAR_MONTH_END = 31;   // 일(日) 자리에 이 값을 쓰면 '그달 마지막 날'(그믐)

const DAY = 86400000;
const toMs = (s) => Date.UTC(...s.split("-").map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
const toStr = (ms) => new Date(ms).toISOString().slice(0, 10);

// 음력 → 양력 "YYYY-MM-DD". 그달에 없는 날(29일까지인 달의 30일)은 마지막 날로 본다.
// 윤달이 든 해에는 생일·기일 관례대로 평달을 쓴다. 표에 없는 해는 null.
export function lunarToSolar(year, month, day) {
  const row = YEARS[year];
  if (!row) return null;
  const [newYear, leap, lengths] = row;
  const idx = month - 1 + (leap && month > leap ? 1 : 0);
  let ms = toMs(newYear);
  for (let i = 0; i < idx; i++) ms += (29 + Number(lengths[i])) * DAY;
  return toStr(ms + (Math.min(day, 29 + Number(lengths[idx])) - 1) * DAY);
}

// 양력 "YYYY-MM-DD" → 음력 { year, month, day, leap }. 표 밖의 날짜는 null.
export function solarToLunar(dateStr) {
  const ms = toMs(dateStr);
  let year = Number(dateStr.slice(0, 4));
  if (!YEARS[year] || ms < toMs(YEARS[year][0])) year--;
  if (!YEARS[year]) return null;
  const [newYear, leapMonth, lengths] = YEARS[year];
  let left = Math.round((ms - toMs(newYear)) / DAY);
  for (let i = 0; i < lengths.length; i++) {
    const len = 29 + Number(lengths[i]);
    if (left < len) {
      const leap = !!leapMonth && i === leapMonth;
      return { year, month: i + 1 - (leapMonth && i >= leapMonth ? 1 : 0), day: left + 1, leap };
    }
    left -= len;
  }
  return null;
}
