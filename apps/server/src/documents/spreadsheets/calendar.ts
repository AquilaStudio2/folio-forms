const day = 86_400_000;
const dateEpoch = (date1904: boolean) =>
  date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
// Four-digit Buddhist years only.
const maxTime = Date.UTC(9456, 11, 31);

export const spreadsheetBuddhistDate = (
  serial: number,
  date1904: boolean
): string => {
  const time =
    dateEpoch(date1904) + (serial - (!date1904 && serial > 60 ? 1 : 0)) * day;
  if (
    !Number.isInteger(serial) ||
    serial < (date1904 ? 0 : 1) ||
    time > maxTime ||
    (!date1904 && serial === 60)
  ) {
    throw new Error("Invalid Excel calendar date");
  }
  const date = new Date(time);
  return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${date.getUTCFullYear() + 543}`;
};

export const dateSerial = (value: string, date1904: boolean): number => {
  if (value.length !== 10 || !/^\d{2}\/\d{2}\/\d{4}$/u.test(value)) {
    throw new Error("Enter a Buddhist calendar date (dd/mm/yyyy)");
  }
  const [date, month, year] = value.split("/").map(Number) as [
    number,
    number,
    number,
  ];
  const time = Date.UTC(year - 543, month - 1, date);
  const serial =
    (time - dateEpoch(date1904)) / day +
    (!date1904 && time >= Date.UTC(1900, 2, 1) ? 1 : 0);
  if (spreadsheetBuddhistDate(serial, date1904) !== value) {
    throw new Error("Invalid Buddhist calendar date");
  }
  return serial;
};

export const buddhistDateFormat = (serial: number, year: string): string =>
  `[=${serial}]dd/mm/"${year}";[$-107041E]dd/mm/yyyy`;
