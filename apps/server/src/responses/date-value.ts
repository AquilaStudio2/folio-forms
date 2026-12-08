// oxlint-disable func-style prefer-destructuring no-await-in-loop no-use-before-define no-nested-ternary complexity no-shadow -- Route modules keep declaration order and sequential persistence invariants.

const dateFieldPattern = /^\d{4}-\d{2}-\d{2}$/u;
export const isValidDateFieldValue = (value: string): boolean => {
  if (!dateFieldPattern.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
};

export const spreadsheetAnswerDateIso = (value: string): string | null => {
  if (isValidDateFieldValue(value)) {
    return value;
  }
  if (value.length !== 10 || !/^\d{2}\/\d{2}\/\d{4}$/u.test(value)) {
    return null;
  }
  const year = Number(value.slice(6)) - 543;
  const iso = `${year}-${value.slice(3, 5)}-${value.slice(0, 2)}`;
  return year >= 1900 && isValidDateFieldValue(iso) ? iso : null;
};

export const spreadsheetAnswerDateBuddhist = (iso: string): string | null => {
  if (!isValidDateFieldValue(iso)) {
    return null;
  }
  const year = Number(iso.slice(0, 4));
  return year >= 1900 && year <= 9456
    ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${year + 543}`
    : null;
};
