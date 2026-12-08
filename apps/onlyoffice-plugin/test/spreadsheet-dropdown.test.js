import { expect, test } from "bun:test";

import { installSpreadsheetDropdown } from "../src/spreadsheet-dropdown.js";

// oxlint-disable prefer-await-to-callbacks -- Native listeners and frame callbacks are synchronous test drivers.

const range = (c1, r1, c2 = c1, r2 = r1) => ({ c1, c2, r1, r2 });

const editorFixture = () => {
  let current = range(0, 0);
  let frame;
  let visible;
  const entriesMenu = {
    hide: () => {
      visible = undefined;
    },
    isVisible: () => Boolean(visible),
  };
  const opened = [];
  const listeners = new Map();
  const listen = (target) => ({
    addEventListener(type, callback) {
      listeners.set(`${target}:${type}`, callback);
    },
    removeEventListener(type) {
      listeners.delete(`${target}:${type}`);
    },
  });
  const names = new Map([
    ["scalar", range(1, 2)],
    ["table", range(2, 5, 5, 7)],
    ["folio_column_category", range(4, 5, 4, 7)],
    ["project", range(6, 2)],
    ["locked", range(7, 2)],
    ["confirmed", range(1, 4)],
  ]);
  const merged = range(1, 2, 2);
  const sheet = {
    getId: () => "sheet",
    getLockedCell: (col) => col === 7,
    getMergedByCell: (row, col) =>
      row === 2 && (col === 1 || col === 2) ? merged : null,
    getSheetProtection: (type) => type === undefined,
    workbook: {
      getDefinesNames: (key) => (names.has(key) ? { ref: key } : null),
    },
  };
  class Worksheet {
    model = sheet;
  }
  const view = Object.assign(new Worksheet(), {
    getActiveCell: () => current,
    getCursorTypeFromXY: (col, row) => ({
      col,
      isDataValidation: col === 0,
      row,
      target: col === 0 ? "arrow" : "cell",
    }),
    setSelection: (selected) => {
      current = selected;
    },
  });
  const element = {
    ...listen("grid"),
    contains: (target) => target === element,
  };
  const workbook = {
    canEdit: () => true,
    controller: {
      _getCoordinates: (event) => ({ x: event.clientX, y: event.clientY }),
      element,
      getSelectionDialogMode: () => false,
      gotFocus: Boolean,
      handlers: {
        trigger(event) {
          if (event === "onDataValidation") {
            visible = entriesMenu.isVisible() ? undefined : current;
            listeners.get("native:asc_onValidationListMenu")?.();
            opened.push(current);
          }
        },
      },
    },
    element,
    getCellEditMode: () => false,
    getWorksheet: () => view,
  };
  const location = { origin: "http://localhost" };
  const parent = {
    ...listen("window"),
    Asc: {
      Range: function Range(c1, r1, c2, r2) {
        Object.assign(this, range(c1, r1, c2, r2));
      },
      c_oAscCleanOptions: {},
      c_oAscPopUpSelectorType: {},
      c_oAscSheetProtectType: { selectUnlockedCells: "selectUnlockedCells" },
      editor: {
        asc_registerCallback(type, callback) {
          listeners.set(`native:${type}`, callback);
        },
        asc_unregisterCallback(type) {
          listeners.delete(`native:${type}`);
        },
        wb: workbook,
      },
    },
    AscCommon: { getPtrEvtName: (type) => `pointer${type}` },
    AscCommonExcel: {
      c_oTargetType: { Cells: "cell" },
      getRangeByRef: (key) => [{ bbox: names.get(key), worksheet: sheet }],
    },
    SSE: { getController: () => ({ documentHolder: { entriesMenu } }) },
    cancelAnimationFrame: () => {
      frame = null;
    },
    location,
    requestAnimationFrame: (callback) => {
      frame = callback;
    },
  };
  element.ownerDocument = { defaultView: parent };
  installSpreadsheetDropdown(
    { location, parent },
    {
      fields: [
        { anchor: "scalar", type: "dropdown" },
        { anchor: "confirmed", type: "boolean" },
        { anchor: "project", source: "pdms-project-name", type: "dropdown" },
        { anchor: "locked", type: "dropdown" },
      ],
      table: {
        anchor: "table",
        columns: [{ id: "category", offset: 0, type: "dropdown" }],
      },
    }
  );
  const tap = (
    col,
    row,
    {
      drag = false,
      from = "grid",
      nativeMenu = false,
      pinch = false,
      pointerType = "mouse",
    } = {}
  ) => {
    const event = {
      button: 0,
      clientX: col,
      clientY: row,
      pointerId: 1,
      pointerType,
      target: from === "grid" ? element : {},
    };
    listeners.get("window:pointerdown")?.(event);
    if (drag) {
      listeners.get("window:pointermove")?.({ ...event, clientX: col + 12 });
    }
    if (pinch) {
      listeners.get("window:pointerdown")?.({
        ...event,
        isPrimary: false,
        pointerId: 2,
      });
    }
    if (pointerType !== "touch" && col !== 0) {
      current = sheet.getMergedByCell(row, col) ?? range(col, row);
    }
    if (nativeMenu) {
      workbook.controller.handlers.trigger("onDataValidation");
    }
    listeners.get("window:pointerup")?.(event);
    frame?.();
    frame = null;
  };
  return {
    menuAt: () => visible,
    names,
    opened,
    tap,
    teardown: () => listeners.get("window:pagehide")(),
  };
};

test("one click switches lists or selects an ordinary cell without leaving a stale list", () => {
  const { menuAt, tap } = editorFixture();
  tap(1, 2);
  expect(menuAt()).toEqual(range(1, 2, 2));
  tap(1, 4);
  expect(menuAt()).toEqual(range(1, 4));
  tap(1, 2);
  expect(menuAt()).toEqual(range(1, 2, 2));
  tap(1, 1);
  expect(menuAt()).toBeUndefined();
});

test("opens the native List from a touch with stale selection, then re-click", () => {
  const { opened, tap } = editorFixture();
  tap(2, 2, { pointerType: "touch" });
  tap(2, 2);
  expect(opened).toEqual([range(1, 2, 2), range(1, 2, 2)]);
});

test("touch arrow opens the selected dropdown once; a pinch does not open it", () => {
  const { opened, tap } = editorFixture();
  tap(2, 2, { pinch: true, pointerType: "touch" });
  tap(2, 2);
  tap(0, 2, { pointerType: "touch" });
  tap(0, 2, { nativeMenu: true, pointerType: "touch" });
  expect(opened).toEqual([range(1, 2, 2), range(1, 2, 2), range(1, 2, 2)]);
});

test("uses current named rows and column, not the old position or column offset", () => {
  const { names, opened, tap } = editorFixture();
  names.set("table", range(2, 8, 5, 10));
  names.set("folio_column_category", range(4, 8, 4, 10));
  tap(4, 7);
  tap(2, 8);
  tap(4, 8);
  expect(opened).toEqual([range(4, 8)]);
});

test("leaves native arrow, menu, project picker, locked cells and drag alone", () => {
  const { opened, tap, teardown } = editorFixture();
  tap(0, 2);
  tap(1, 2, { from: "menu" });
  tap(6, 2);
  tap(7, 2);
  tap(1, 2, { drag: true });
  tap(1, 2);
  teardown();
  tap(1, 2);
  expect(opened).toEqual([range(1, 2, 2)]);
});
