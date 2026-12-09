import type { ComponentPropsWithRef } from "react";
import { useEffect, useId, useRef, useState } from "react";

export interface TypedSpreadsheetField {
  id: string;
  label: string;
  options?: readonly string[];
  type: "text" | "date" | "boolean" | "dropdown" | "number";
}

type Value = string | number | boolean | null;
interface InputProps {
  field: TypedSpreadsheetField;
  onChange: (value: Value) => void;
  onRawChange?: (raw: string, value: Value | undefined) => void;
  rawValue?: string;
  storedTypeInvalid?: boolean;
  onValidityChange?: (valid: boolean) => void;
  value: Value;
}

const buddhistYearOffset = 543;
const firstExcelYear = 1900;
const lastExcelYear = 9999 - buddhistYearOffset;
const monthNames = [
  "มกราคม",
  "กุมภาพันธ์",
  "มีนาคม",
  "เมษายน",
  "พฤษภาคม",
  "มิถุนายน",
  "กรกฎาคม",
  "สิงหาคม",
  "กันยายน",
  "ตุลาคม",
  "พฤศจิกายน",
  "ธันวาคม",
];
const weekdays = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];
const twoDigits = (value: number) => String(value).padStart(2, "0");

const parseDate = (raw: string) => {
  const match = /^(?<day>\d{2})\/(?<month>\d{2})\/(?<year>\d{4})$/u.exec(raw);
  if (!match?.groups || match[0] !== raw) {
    return null;
  }
  const day = Number(match.groups.day);
  const month = Number(match.groups.month) - 1;
  const year = Number(match.groups.year) - buddhistYearOffset;
  if (year < firstExcelYear || year > lastExcelYear) {
    return null;
  }
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCMonth() === month && date.getUTCDate() === day
    ? date
    : null;
};

const parseInput = (type: "date" | "number", raw: string) => {
  if (raw === "") {
    return null;
  }
  if (type === "date") {
    return parseDate(raw) ? raw : undefined;
  }
  if (
    raw.trim() !== raw ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw)
  ) {
    return;
  }
  const number = Number(raw);
  return Number.isFinite(number) ? number : undefined;
};

const ThaiCalendar = ({
  id,
  label,
  onClose,
  onSelect,
  selected,
}: {
  id: string;
  label: string;
  onClose: () => void;
  onSelect: (raw: string) => void;
  selected: string;
}) => {
  const [month, setMonth] = useState(() => {
    const date = parseDate(selected);
    const today = new Date();
    return date
      ? new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth()))
      : new Date(Date.UTC(today.getFullYear(), today.getMonth()));
  });
  const year = month.getUTCFullYear();
  const index = month.getUTCMonth();
  const yearBE = year + buddhistYearOffset;
  const dayCount = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();

  return (
    <section
      aria-label={`ปฏิทิน ${label}`}
      className="rounded-md border p-2"
      id={id}
      lang="th"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          aria-label="เดือนก่อนหน้า"
          disabled={year === firstExcelYear && index === 0}
          onClick={() => setMonth(new Date(Date.UTC(year, index - 1)))}
          type="button"
        >
          ‹
        </button>
        <span aria-live="polite">
          {monthNames[index]} {yearBE}
        </span>
        <button
          aria-label="เดือนถัดไป"
          disabled={year === lastExcelYear && index === 11}
          onClick={() => setMonth(new Date(Date.UTC(year, index + 1)))}
          type="button"
        >
          ›
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center">
        {weekdays.map((day) => (
          <span key={day}>{day}</span>
        ))}
        {Array.from({ length: dayCount }, (_, offset) => {
          const day = offset + 1;
          const raw = `${twoDigits(day)}/${twoDigits(index + 1)}/${yearBE}`;
          return (
            <button
              aria-label={raw}
              aria-pressed={raw === selected}
              className="rounded-md hover:bg-muted aria-pressed:bg-muted"
              key={raw}
              onClick={() => onSelect(raw)}
              style={
                offset === 0
                  ? { gridColumnStart: month.getUTCDay() + 1 }
                  : undefined
              }
              type="button"
            >
              {day}
            </button>
          );
        })}
      </div>
    </section>
  );
};

const textInputError = (value: Value) =>
  value === null || typeof value === "string" || Number.isFinite(value)
    ? null
    : "ค่าเดิมไม่ใช่ข้อความ กรุณากรอกข้อความที่ต้องการอีกครั้ง";

export const typedSpreadsheetFieldError = (
  { type, options }: TypedSpreadsheetField,
  value: Value,
  raw = String(value ?? ""),
  storedTypeInvalid = false
) => {
  if (storedTypeInvalid) {
    return "ชนิดข้อมูลเดิมไม่ถูกต้อง กรุณากรอกค่าใหม่";
  }
  switch (type) {
    case "date": {
      return parseInput(type, raw) === undefined
        ? "กรุณากรอกวันที่จริงในรูปแบบ dd/mm/yyyy (พ.ศ.)"
        : undefined;
    }
    case "number": {
      return (value !== null && typeof value !== "number") ||
        parseInput(type, raw) === undefined
        ? "กรุณากรอกตัวเลข"
        : undefined;
    }
    case "dropdown": {
      return value !== null && !options?.some((option) => option === value)
        ? "กรุณาเลือกจากรายการ"
        : undefined;
    }
    case "boolean": {
      return value !== null && typeof value !== "boolean"
        ? "ค่าเดิมไม่ใช่ค่าช่องทำเครื่องหมาย กรุณาเลือกใช่หรือไม่"
        : undefined;
    }
    default: {
      return textInputError(value);
    }
  }
};

const Dropdown = ({
  options,
  error,
  value,
  onChange,
  ...props
}: Pick<InputProps, "value" | "onChange"> & {
  error: string | null | undefined;
  options?: readonly string[];
} & Omit<ComponentPropsWithRef<"select">, "value" | "onChange">) => {
  const selectedIndex =
    typeof value === "string" ? options?.indexOf(value) : undefined;
  let selected = String(selectedIndex ?? -1);
  if (error) {
    selected = "invalid";
  }
  return (
    <select
      {...props}
      className="rounded-md border p-2"
      onChange={(event) =>
        onChange(options?.[Number(event.currentTarget.value)] ?? null)
      }
      value={selected}
    >
      {error && (
        <option disabled value="invalid">
          {String(value)} (ไม่อยู่ในรายการ)
        </option>
      )}
      <option value={-1}>— เลือก —</option>
      {options?.map((option, index) => (
        <option key={option} value={index}>
          {option}
        </option>
      ))}
    </select>
  );
};

const TypedInput = ({
  field,
  value,
  onChange,
  onRawChange,
  rawValue,
  onValidityChange,
  storedTypeInvalid,
}: InputProps) => {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const calendarTrigger = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<{ raw: string; value: Value }>();
  const [calendarOpen, setCalendarOpen] = useState(false);
  const { type, label, options } = field;
  const raw =
    rawValue ??
    (draft && Object.is(draft.value, value) ? draft.raw : String(value ?? ""));
  if (draft && !Object.is(draft.value, value)) {
    setDraft(undefined);
  }

  const error = typedSpreadsheetFieldError(
    field,
    value,
    raw,
    storedTypeInvalid
  );
  useEffect(() => {
    (input.current ?? select.current)?.setCustomValidity(error ?? "");
    onValidityChange?.(!error);
  }, [error, onValidityChange]);

  const update = (text: string) => {
    if (type !== "date" && type !== "number") {
      onChange(text);
      return;
    }
    const next = parseInput(type, text);
    if (onRawChange) {
      onRawChange(text, next);
      return;
    }
    setDraft({ raw: text, value: next === undefined ? value : next });
    if (next !== undefined) {
      onChange(next);
    }
  };
  const closeCalendar = () => {
    setCalendarOpen(false);
    calendarTrigger.current?.focus();
  };
  const validation = {
    "aria-describedby": error ? `${id}-error` : undefined,
    "aria-invalid": error ? true : undefined,
  };

  let control;
  switch (type) {
    case "boolean": {
      control = (
        <>
          <input
            {...validation}
            checked={value === true}
            id={id}
            onChange={(event) => onChange(event.currentTarget.checked)}
            ref={input}
            type="checkbox"
          />
          {error && (
            <button onClick={() => onChange(false)} type="button">
              ตั้งค่าเป็นไม่
            </button>
          )}
          <span>{value === true ? "ใช่" : "ไม่"}</span>
        </>
      );
      break;
    }
    case "dropdown": {
      control = (
        <Dropdown
          {...validation}
          error={error}
          id={id}
          onChange={onChange}
          options={options}
          ref={select}
          value={value}
        />
      );
      break;
    }
    default: {
      control = (
        <input
          {...validation}
          autoComplete="off"
          className="rounded-md border p-2 placeholder:opacity-50"
          id={id}
          inputMode={type === "number" ? "decimal" : undefined}
          onChange={(event) => update(event.currentTarget.value)}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text/plain");
            if (type !== "text" && /[\r\n]/u.test(text)) {
              event.preventDefault();
              update(text);
            }
          }}
          placeholder={type === "date" ? "dd/mm/yyyy" : undefined}
          ref={input}
          type="text"
          value={raw}
        />
      );
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id}>{label}</label>
      {control}
      {type === "date" && (
        <>
          <button
            aria-controls={calendarOpen ? `${id}-calendar` : undefined}
            aria-expanded={calendarOpen}
            aria-label={`เปิดปฏิทิน ${label}`}
            className="rounded-md border p-2"
            onClick={() => setCalendarOpen(!calendarOpen)}
            ref={calendarTrigger}
            type="button"
          >
            ปฏิทิน พ.ศ.
          </button>
          {calendarOpen && (
            <ThaiCalendar
              id={`${id}-calendar`}
              label={label}
              onClose={closeCalendar}
              onSelect={(date) => {
                update(date);
                closeCalendar();
              }}
              selected={raw}
            />
          )}
        </>
      )}
      {error && (
        <p className="basis-full text-sm text-destructive" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
};

export const TypedSpreadsheetInput = (props: InputProps) => (
  <TypedInput key={props.field.id} {...props} />
);
