import { expect, test } from "bun:test";

import { installSpreadsheetDateHint } from "../src/spreadsheet-date-hint.js";

const element = () => ({
  remove() {
    this.removed = true;
  },
  replaceChildren(...children) {
    this.children = children;
  },
  setAttribute(key, value) {
    this[key] = value;
  },
  style: {},
});
const range = (c1, r1, c2 = c1, r2 = r1) => ({ c1, c2, r1, r2 });

test("native date hints follow blank scalar, merged and visible table cells without intercepting entry", () => {
  let layer;
  const canvas = {
    after(value) {
      layer = value;
    },
    clientHeight: 400,
    clientWidth: 800,
    offsetLeft: 0,
    offsetTop: 0,
    ownerDocument: { createElement: element },
  };
  const merge = range(1, 0, 2);
  const names = {
    body: range(0, 8, 2, 40),
    folio_column_service: range(1, 8),
    merged: range(2, 0),
    plain: range(0, 0),
  };
  const values = new Map([
    ["9:1", "8 ธ.ค. 69"],
    ["10:1", 0],
    ["11:1", "formula"],
  ]);
  const checked = [];
  const model = {
    _getCellNoEmpty(row, col, readCell) {
      const address = `${row}:${col}`;
      checked.push(address);
      readCell(values.has(address) ? { isNullText: () => false } : null);
    },
    getId: () => "Sheet1",
    getLockedCell: (col, row) => col === 1 && row === 12,
    getMergedByCell: (row, col) => (row === 0 && col >= 1 ? merge : null),
    getSheetProtection: () => true,
    workbook: { getDefinesNames: (key) => names[key] && { ref: key } },
  };
  const view = Object.assign(Object.create({ _drawCellsAndBorders() {} }), {
    cellsLeft: 24,
    cellsTop: 20,
    getCellCoord(col, row) {
      return { _height: 20, _width: 75, _x: 24 + col * 75, _y: 20 + row * 20 };
    },
    model,
    visibleRange: range(0, 0, 4, 12),
  });
  let editing = false;
  const cellEditor = { options: { bbox: range(1, 8) } };
  let drawFrame;
  let editChanged;
  let pagehide;
  const editor = {
    asc_getCellEditMode: () => editing,
    asc_registerCallback: (_, listener) => {
      editChanged = listener;
    },
    asc_unregisterCallback: () => {
      editChanged = null;
    },
    wb: { canvas, cellEditor, getWorksheet: () => view },
  };
  const origin = "http://localhost:8080";
  const host = {
    Asc: { editor },
    AscCommonExcel: {
      getRangeByRef: (ref) => [{ bbox: names[ref], worksheet: model }],
    },
    addEventListener: (_, listener) => {
      pagehide = listener;
    },
    cancelAnimationFrame: () => {
      drawFrame = null;
    },
    location: { origin },
    requestAnimationFrame: (draw) => {
      drawFrame = draw;
      return 1;
    },
  };
  const flush = () => {
    const run = drawFrame;
    drawFrame = null;
    run();
  };
  const positions = () =>
    layer.children.map((child) => [
      child.textContent,
      child.style.left,
      child.style.top,
      child.style.width,
    ]);

  installSpreadsheetDateHint(
    { location: { origin }, parent: host },
    {
      fields: [
        { anchor: "plain", type: "date" },
        { anchor: "merged", type: "date" },
      ],
      table: {
        anchor: "body",
        columns: [{ id: "service", offset: 2, type: "date" }],
      },
    }
  );
  flush();
  expect(layer.style.pointerEvents).toBe("none");
  expect(layer["aria-hidden"]).toBe("true");
  expect(positions()).toEqual([
    ["dd/mm/yyyy", "27px", "20px", "69px"],
    ["dd/mm/yyyy", "102px", "20px", "144px"],
    ["dd/mm/yyyy", "102px", "180px", "69px"],
  ]);
  expect(checked).not.toContain("13:1");

  const [scalar, merged, table] = positions();
  editing = true;
  editChanged();
  flush();
  expect(positions()).toEqual([scalar, merged]);
  cellEditor.options.bbox = merge;
  editChanged();
  flush();
  expect(positions()).toEqual([scalar, table]);
  cellEditor.options.bbox = range(3, 8);
  editChanged();
  flush();
  expect(positions()).toEqual([scalar, merged, table]);
  values.set("8:1", 46_634);
  editing = false;
  editChanged();
  flush();
  expect(positions()).toHaveLength(2);

  names.body = range(0, 13, 2, 40);
  view.visibleRange = range(0, 13, 4, 13);
  view._drawCellsAndBorders();
  // The sheet has scrolled; the previous frame's hints must no longer be visible.
  expect(positions()).toEqual([]);
  flush();
  expect(positions()).toEqual([["dd/mm/yyyy", "102px", "280px", "69px"]]);
  pagehide();
  expect(layer.removed).toBe(true);
  expect(editChanged).toBeNull();
});
