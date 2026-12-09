import { expect, test } from "bun:test";

import { installDateEntry } from "../src/spreadsheet-date-entry.js";

const fragment = (text) => ({
  clone() {
    return fragment(this.text);
  },
  setFragmentText(value) {
    this.text = value;
  },
  text,
});
const setup = (date1904 = false) => {
  let stored = null;
  let paintedFormat = "dd/mm/yyyy";
  let warning;
  const bbox = { c1: 1, isEqual: (box) => box === bbox, r1: 0 };
  const cell = {
    format: "dd/mm/yyyy",
    getNumberValue: () => stored,
    getType: () => 0,
    isFormula: () => false,
    setNumFormat(value) {
      this.format = value;
    },
  };
  const model = {
    getDataValidation: () => null,
    getRange3: () => cell,
    selectionRange: { ranges: [bbox] },
    workbook: {
      handlers: {
        trigger: (_event, _id, _level, rule) => {
          warning = rule.error;
        },
      },
    },
  };
  const sheet = Object.assign(
    Object.create({
      _getSelectionInfoCell() {
        return { text: "12/8/2026" };
      },
      _saveCellValueAfterEdit(
        _cell,
        fragments,
        _flags,
        _isNotHistory,
        lockDraw
      ) {
        stored = Number(fragments[0].text);
        this.draw(lockDraw);
        return true;
      },
      draw(locked) {
        if (!locked) {
          paintedFormat = cell.format;
        }
      },
    }),
    { getActiveCell: () => bbox, model }
  );
  const cellEditor = {
    open(options) {
      return options;
    },
    setFocus() {},
  };
  const host = {
    Asc: {
      c_oAscError: { ID: { DataValidate: -45 }, Level: { NoCritical: -1 } },
      editor: { wb: { cellEditor, getWorksheet: () => sheet } },
    },
    AscCommon: {
      CellValueType: { Number: 0 },
      History: {
        Create_NewPoint() {},
        EndTransaction() {},
        StartTransaction() {},
      },
      bDate1904: date1904,
    },
    AscCommonExcel: {
      CDataValidation: Object,
      getFragmentsText: (fragments) => fragments.map((f) => f.text).join(""),
    },
  };
  installDateEntry(host, () => true);
  const open = () =>
    cellEditor.open({
      bbox,
      fragments: [fragment("native locale text")],
      saveValueCallback: (parts) => sheet._saveCellValueAfterEdit(cell, parts),
    });
  return {
    cell,
    enter: (value) => open().saveValueCallback([fragment(value)], {}),
    open,
    paintedFormat: () => paintedFormat,
    selectionText: () => sheet._getSelectionInfoCell().text,
    stored: () => stored,
    warning: () => warning,
  };
};

test.each([false, true])(
  "strict native Buddhist date entry, re-edit and rejected replacements (1904=%s)",
  (date1904) => {
    const h = setup(date1904);
    expect(h.enter("08/12/2569")).toBe(true);
    expect(h.stored()).toBe(date1904 ? 44_902 : 46_364);
    expect(h.open().fragments[0].text).toBe("08/12/2569");
    expect(h.cell.format).toContain('dd/mm/"2569"');
    expect(h.selectionText()).toBe("08/12/2569");
    expect(h.paintedFormat()).toContain('dd/mm/"2569"');
    for (const raw of [
      "8/12/2569",
      "8 ธ.ค. 69",
      "2026-12-08",
      "08/12/2026",
      "08/12/69",
      "08/12/2569 ",
      "29/02/2568",
      "31/02/2569",
      "46364",
      "=TODAY()",
      "abc",
    ]) {
      expect(h.enter(raw)).toBe(false);
      expect(h.warning()).toContain("08/12/2569");
      expect(h.stored()).toBe(date1904 ? 44_902 : 46_364);
    }
    expect(h.enter("29/02/2567")).toBe(true);
    expect(h.open().fragments[0].text).toBe("29/02/2567");
    expect(h.paintedFormat()).toContain('dd/mm/"2567"');
  }
);
