import { expect, test } from "bun:test";

import { installSpreadsheetValidationDialog } from "../src/spreadsheet-validation-dialog.js";

const validation = -45;
const unrelated = -1;

const editorHarness = () => {
  const timers = [];
  const alerts = [];
  const location = { origin: "http://localhost" };
  const handlers = {
    trigger(event, id, level, data) {
      timers.push(() => alerts.push({ data, event, id, level }));
    },
  };
  const model = {
    getDataValidation: () => null,
    selectionRange: { activeCell: { col: 0, row: 0 } },
  };
  const cellEditor = {
    close(saveValue, onSave) {
      return saveValue && onSave();
    },
    isOpened: true,
    options: {},
  };
  const parent = {
    Asc: {
      c_oAscError: {
        ID: { DataValidate: validation },
        Level: { NoCritical: 0 },
      },
      editor: {
        wb: { cellEditor, getWorksheet: () => ({ model }) },
        wbModel: { handlers },
      },
    },
    location,
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Native alert scheduling is callback-based.
    setTimeout: (callback) => timers.push(callback),
  };
  const emit = (id, rule) => handlers.trigger("asc_onError", id, 0, rule);
  const flush = () => {
    for (const timer of timers.splice(0)) {
      timer();
    }
  };

  installSpreadsheetValidationDialog({ location, parent });
  return { alerts, cellEditor, emit, flush, model };
};

test("coalesces pending native validation alerts without swallowing a retry or other errors", () => {
  const { alerts, emit, flush } = editorHarness();
  const rule = {};
  emit(validation, rule);
  emit(validation, rule);
  emit(unrelated, rule);
  flush();
  expect(alerts).toEqual([
    { data: rule, event: "asc_onError", id: validation, level: 0 },
    { data: rule, event: "asc_onError", id: unrelated, level: 0 },
  ]);

  // The next attempt after dismissing the first alert must reach native UI again.
  alerts.shift();
  emit(validation, rule);
  flush();
  expect(alerts.at(-1)).toEqual({
    data: rule,
    event: "asc_onError",
    id: validation,
    level: 0,
  });
});

test("reports the actual edit cell for moved legacy and current Folio rules, not selection or rule origin", () => {
  const { alerts, cellEditor, emit, flush, model } = editorHarness();
  const hint =
    "กรุณากรอกวันที่ที่มีอยู่จริงเป็น dd/mm/yyyy โดยใช้ปี พ.ศ. 4 หลัก เช่น 08/12/2569";
  const left = {
    asc_getError() {
      return "Enter a valid value for ช่อง $C$103";
    },
    asc_getErrorStyle: () => 0,
    asc_getErrorTitle: () => "Invalid value",
  };
  const right = {
    asc_getError() {
      return `${hint} · ช่อง: ช่อง $H$103`;
    },
    asc_getErrorTitle: () => "ข้อมูลไม่ถูกต้อง",
  };
  const rules = new Map([
    [2, left],
    [7, right],
  ]);
  model.getDataValidation = (col, row) => (row === 104 ? rules.get(col) : null);

  for (const [col, rule] of [
    [2, left],
    [7, right],
  ]) {
    cellEditor.options.bbox = { c1: col, r1: 104 };
    model.selectionRange.activeCell = { col: col === 2 ? 7 : 2, row: 102 };
    const accepted = cellEditor.close(true, () => {
      emit(validation, rule);
      emit(validation, rule);
      return false;
    });
    expect(accepted).toBe(false);
  }
  flush();
  expect(alerts.map(({ data }) => data.asc_getError())).toEqual([
    "Enter a valid value for C105",
    `${hint} · ช่อง: H105`,
  ]);
  expect(alerts[0].data.asc_getErrorTitle()).toBe("Invalid value");
  expect(alerts[0].data.asc_getErrorStyle()).toBe(0);
  expect(left.asc_getError()).toBe("Enter a valid value for ช่อง $C$103");
  expect(right.asc_getError()).toBe(`${hint} · ช่อง: ช่อง $H$103`);
});

test("keeps human labels and foreign alerts, and never borrows an unrelated edit's address", () => {
  const { alerts, cellEditor, emit, flush, model } = editorHarness();
  const named = {
    asc_getError: () => "Enter a valid value for วัน/เดือน/ปี",
    asc_getErrorTitle: () => "Invalid value",
  };
  const foreign = {
    asc_getError: () => "Enter a valid value for ช่อง $H$103",
    asc_getErrorTitle: () => "Custom validation",
  };
  const stale = {
    asc_getError: () => "Enter a valid value for ช่อง $H$103",
    asc_getErrorTitle: () => "Invalid value",
  };
  model.getDataValidation = (col, row) =>
    col === 27 && row === 104 ? named : null;
  cellEditor.options.bbox = { c1: 27, r1: 104 };
  cellEditor.close(true, () => {
    emit(validation, named);
    emit(validation, foreign);
    emit(validation, stale);
    return false;
  });
  flush();
  expect(alerts.map(({ data }) => data.asc_getError())).toEqual([
    "Enter a valid value for วัน/เดือน/ปี (AB105)",
    "Enter a valid value for ช่อง $H$103",
    "Enter a valid value",
  ]);

  emit(validation, named);
  flush();
  expect(alerts.at(-1).data.asc_getError()).toBe(
    "Enter a valid value for วัน/เดือน/ปี"
  );
});
