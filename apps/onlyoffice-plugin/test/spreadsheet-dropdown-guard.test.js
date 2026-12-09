import { expect, test } from "bun:test";

import { installSpreadsheetDropdownGuard } from "../src/spreadsheet-dropdown-guard.js";

const normal = { c1: 0, c2: 0, r1: 0, r2: 0 };
const dropdown = { ...normal, c1: 1, c2: 2 };
const crossing = { ...normal, c2: 2 };
const date = { ...normal, c1: 3, c2: 3 };

const openEditor = (fieldType = "dropdown") => {
  const clipboard = { bCut: false };
  const paste = { pasteCallBack: null };
  const clean = { All: 0, Comments: 3, Formula: 2, Text: 1 };
  const selector = { Func: 1, None: 0 };
  const pasted = [];
  const dateEdits = [];
  const warnings = [];
  const cutMoves = [];
  const format = { HtmlElement: 4, Internal: 8, Text: 1 };
  const nativeClipboard = {
    pasteData: (view, _format, content) =>
      view.setSelectionInfo(
        "paste",
        typeof content === "string" ? view.active : content
      ),
    pasteProcessor: paste,
  };
  let pasteEnded = 0;
  class Worksheet {
    cutMoves = cutMoves;
    model = { selectionRange: { ranges: [normal] } };
    active = normal;
    selectionDialogMode = false;
    cellPasteHelper = Object.create({
      checkPastedRange: (destination) => destination,
    });
    values = new Map([
      [normal, "plain"],
      [dropdown, "original"],
    ]);
    getActiveCell() {
      return this.active;
    }
    getSelectionDialogMode() {
      return this.selectionDialogMode;
    }
    setSelectionInfo(property, value) {
      if (property === "paste") {
        const destination = this.cellPasteHelper.checkPastedRange(value);
        if (!destination) {
          return false;
        }
        pasted.push(destination);
      } else if (property === "empty" && value === clean.Text) {
        this.values.delete(this.active);
      } else if (property === "value") {
        this.values.set(this.active, value);
      }
    }
    applyFillHandle() {
      this.values.set(dropdown, "fill");
    }
    cleanFillHandleProps() {
      this.activeFillHandle = null;
    }
    moveRangeHandle() {
      this.values.set(dropdown, "move");
    }
    _cleanSelectionMoveRange() {
      this.activeMoveRange = null;
    }
    applyCutRange(from, to) {
      this.cutMoves.push([from, to]);
    }
  }
  const sheet = new Worksheet();
  const wb = {
    _blurCellEditor: () => {
      wb.input.isFocused = false;
    },
    _onEditCell: (options, opened) => {
      if (opened) {
        dateEdits.push(options.newText);
        opened();
      } else {
        sheet.setSelectionInfo("value", "typed");
      }
    },
    cellEditor: { close: (save, done) => done?.(save) },
    element: {
      ownerDocument: {
        defaultView: {
          Asc: { c_oAscCleanOptions: clean, c_oAscPopUpSelectorType: selector },
          AscCommon: {
            CellValueType: { Bool: 2 },
            c_oAscClipboardDataFormat: format,
            g_clipboardBase: clipboard,
            g_specialPasteHelper: {
              Paste_Process_End: () => (pasteEnded += 1),
            },
          },
          AscCommonExcel: {
            CCellValue: Object,
            CEditorEnterOptions: Object,
            g_clipboardExcel: nativeClipboard,
          },
          Common: { UI: { warning: ({ msg }) => warnings.push(msg) } },
        },
      },
    },
    getCellEditMode: () => false,
    getWorksheet: () => sheet,
    input: { isFocused: false },
    insertInCellEditor: (value, type) =>
      sheet.setSelectionInfo(
        "value",
        type === selector.None ? value : `=${value}`
      ),
    isProtectedFromCut: () => false,
    showAutoComplete: () =>
      wb.insertInCellEditor("neighbor's value", selector.None),
  };
  const unsafe = installSpreadsheetDropdownGuard(
    { wb },
    (view, range) =>
      view === sheet &&
      range.c2 >= dropdown.c1 &&
      range.c1 <= dropdown.c2 &&
      fieldType,
    (view, range) =>
      view === sheet && range.c1 <= date.c1 && range.c2 >= date.c2
  );
  return {
    clean,
    clipboard,
    cutMoves,
    dateEdits,
    format,
    nativeClipboard,
    paste,
    pasteEnded: () => pasteEnded,
    pasted,
    selector,
    sheet,
    unsafe,
    warnings,
    wb,
  };
};

test("dropdown accepts native choice, not typed edits, formula input or unrelated suggestions", () => {
  const { wb, sheet, selector, unsafe } = openEditor();
  sheet.active = dropdown;
  wb.input.isFocused = true;
  wb._onEditCell();
  wb.insertInCellEditor("SUM", selector.Func, true);
  wb.showAutoComplete();
  expect(wb.input.isFocused).toBe(false);
  expect(sheet.values.get(dropdown)).toBe("original");

  wb.insertInCellEditor("native choice", selector.None, false);
  expect(sheet.values.get(dropdown)).toBe("native choice");
  sheet.active = normal;
  wb._onEditCell();
  expect(sheet.values.get(normal)).toBe("typed");

  unsafe();
  sheet.active = dropdown;
  wb._onEditCell();
  expect(sheet.values.get(dropdown)).toBe("typed");
});

test("only Boolean fields commit TRUE/FALSE menu choices as typed cells", () => {
  const { wb, sheet, selector } = openEditor("boolean");
  sheet.active = dropdown;
  wb.insertInCellEditor({ text: "TRUE" }, selector.None, false);
  expect(sheet.values.get(dropdown)).toMatchObject({ number: 1, type: 2 });
  wb.insertInCellEditor("FALSE", selector.None, false);
  expect(sheet.values.get(dropdown)).toMatchObject({ number: 0, type: 2 });
  const ordinary = openEditor();
  ordinary.sheet.active = dropdown;
  ordinary.wb.insertInCellEditor("FALSE", ordinary.selector.None, false);
  expect(ordinary.sheet.values.get(dropdown)).toBe("FALSE");
});

test("paste crossing a dropdown rejects the whole paste without blocking unrelated paste", () => {
  const { sheet, paste, pasted, pasteEnded } = openEditor();
  const results = [];
  paste.pasteCallBack = (success) => results.push(success);
  expect(sheet.setSelectionInfo("paste", [normal, crossing])).toBe(false);
  expect(results).toEqual([false]);
  expect(pasteEnded()).toBe(1);
  expect(pasted).toEqual([]);

  sheet.setSelectionInfo("paste", normal);
  expect(pasted).toEqual([normal]);
});

test("clear, cut, drag and autofill cannot overwrite dropdown cells", () => {
  const { wb, sheet, clipboard, clean } = openEditor();
  sheet.model.selectionRange.ranges = [crossing];
  sheet.setSelectionInfo("empty", clean.Text);
  expect(sheet.values.get(normal)).toBe("plain");
  expect(wb.isProtectedFromCut()).toBe(false);
  clipboard.bCut = true;
  expect(wb.isProtectedFromCut()).toBe(true);
  sheet.activeFillHandle = crossing;
  sheet.applyFillHandle();
  sheet.moveRangeHandle(normal, dropdown, true);
  sheet.moveRangeHandle(dropdown, normal, false);
  expect(sheet.values.get(dropdown)).toBe("original");

  sheet.model.selectionRange.ranges = [normal];
  expect(wb.isProtectedFromCut()).toBe(false);
  sheet.setSelectionInfo("empty", clean.Text);
  expect(sheet.values.has(normal)).toBe(false);
});

test("single grid Date paste reaches native editor as raw text, before coercion", () => {
  const { dateEdits, format, nativeClipboard, pasted, sheet, warnings } =
    openEditor();
  sheet.active = date;
  sheet.model.selectionRange.ranges = [date];
  const paste = (raw) => nativeClipboard.pasteData(sheet, format.Text, raw);
  paste("29/02/2567");
  paste("2/9/69");
  expect(dateEdits).toEqual(["29/02/2567", "2/9/69"]);
  expect(pasted).toEqual([]);
  expect(paste("29/02/2567\t08/12/2569")).toBe(false);
  expect(warnings).toHaveLength(1);
});

test("rich and multicell grid paste crossing Date cells warns without changing any cells", () => {
  const {
    dateEdits,
    format,
    nativeClipboard,
    pasteEnded,
    pasted,
    sheet,
    warnings,
  } = openEditor();
  sheet.model.selectionRange.ranges = [normal];
  for (const clipboardFormat of [
    format.HtmlElement,
    format.Internal,
    format.Text,
  ]) {
    expect(
      nativeClipboard.pasteData(sheet, clipboardFormat, [normal, date])
    ).toBe(false);
  }
  expect(dateEdits).toEqual([]);
  expect(pasted).toEqual([]);
  expect(pasteEnded()).toBe(3);
  expect(warnings).toHaveLength(3);
  expect(warnings[0]).toContain("dd/mm/yyyy");
  nativeClipboard.pasteData(sheet, format.HtmlElement, normal);
  expect(pasted).toEqual([normal]);
});

test("backward fill and move gestures cannot write or remove Date cells", () => {
  const { cutMoves, sheet, warnings } = openEditor();
  const stopped = [];
  const done = (success) => stopped.push(success);
  sheet.activeFillHandle = { ...normal, c1: 4, c2: 3 };
  sheet.applyFillHandle(0, 0, false, false, done);
  expect(sheet.activeFillHandle).toBeNull();
  sheet.moveRangeHandle(normal, date, true, undefined, done);
  sheet.moveRangeHandle(date, normal, false, undefined, done);
  sheet.applyCutRange(normal, date);
  expect(stopped).toEqual([false, false, false]);
  expect(cutMoves).toEqual([]);
  expect(warnings).toHaveLength(4);
  sheet.applyCutRange(normal, normal);
  expect(cutMoves).toEqual([[normal, normal]]);
});
