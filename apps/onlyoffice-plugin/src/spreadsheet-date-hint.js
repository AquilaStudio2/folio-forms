import { spreadsheetColumnAnchor } from "./spreadsheet-columns.js";

const installed = Symbol.for("folio.spreadsheet-date-hint");
const isDate = (field) =>
  field.type === "date" &&
  !field.computed &&
  !field.source &&
  !field.attachment &&
  !field.unbound;
const visible = (index, frozen, start, end) =>
  index < frozen || (index >= start && index <= end);

export const installSpreadsheetDateHint = (pluginWindow, bindings) => {
  if (!bindings) {
    return true;
  }
  const fields = bindings.fields.filter(isDate);
  const { table } = bindings;
  const columns = table?.columns.filter(isDate) ?? [];
  if (fields.length === 0 && columns.length === 0) {
    return true;
  }
  const host = pluginWindow.parent;
  if (host === pluginWindow) {
    return false;
  }
  let editor;
  try {
    if (host.location.origin !== pluginWindow.location.origin) {
      return false;
    }
    editor = host.Asc?.editor;
  } catch {
    return false;
  }
  if (host[installed]) {
    return true;
  }

  const book = editor?.wb;
  const sheet = book?.getWorksheet();
  const canvas = book?.canvas;
  const getRangeByRef = host.AscCommonExcel?.getRangeByRef;
  if (!sheet?._drawCellsAndBorders || !canvas || !getRangeByRef) {
    return false;
  }

  const layer = canvas.ownerDocument.createElement("div");
  layer.setAttribute("aria-hidden", "true");
  layer.className = "folio-spreadsheet-date-hints";
  Object.assign(layer.style, {
    overflow: "hidden",
    pointerEvents: "none",
    position: "absolute",
    userSelect: "none",
  });
  canvas.after(layer);

  const editedRange = () =>
    editor.asc_getCellEditMode() ? book.cellEditor.options?.bbox : null;

  const render = () => {
    const view = book.getWorksheet();
    if (!view?.visibleRange) {
      layer.replaceChildren();
      return;
    }
    const { model, topLeftFrozenCell, visibleRange } = view;
    const editing = editedRange();
    const frozenCol = topLeftFrozenCell?.getCol0() ?? 0;
    const frozenRow = topLeftFrozenCell?.getRow0() ?? 0;
    const namedRange = (anchor) => {
      const name = model.workbook.getDefinesNames(anchor, model.getId());
      const ranges = name?.ref && getRangeByRef(name.ref, model, true, true);
      return ranges?.length === 1 && ranges[0].worksheet === model
        ? ranges[0].bbox
        : null;
    };
    const hints = [];
    const protectedSheet = model.getSheetProtection();
    const addHint = (col, row) => {
      if (
        (editing?.c1 === col && editing.r1 === row) ||
        !visible(col, frozenCol, visibleRange.c1, visibleRange.c2) ||
        !visible(row, frozenRow, visibleRange.r1, visibleRange.r2) ||
        (protectedSheet && model.getLockedCell(col, row))
      ) {
        return;
      }
      let blank = false;
      model._getCellNoEmpty(row, col, (cell) => {
        blank = !cell || cell.isNullText();
      });
      if (!blank) {
        return;
      }
      const merge = model.getMergedByCell(row, col);
      if (merge && (merge.c1 !== col || merge.r1 !== row)) {
        return;
      }
      const start = view.getCellCoord(col, row);
      const end = merge ? view.getCellCoord(merge.c2, merge.r2) : start;
      const left = Math.min(start._x, end._x + end._width);
      const width = Math.abs(end._x + end._width - start._x);
      const height = end._y + end._height - start._y;
      if (width <= 6 || height <= 3) {
        return;
      }
      const fontSize = Math.min(12, height - 2, (width - 6) / 5.5);
      const hint = canvas.ownerDocument.createElement("span");
      hint.textContent = "dd/mm/yyyy";
      Object.assign(hint.style, {
        color: "#767676",
        font: `${fontSize}px/${height}px Arial, sans-serif`,
        left: `${left + 3}px`,
        opacity: "0.7",
        overflow: "hidden",
        position: "absolute",
        top: `${start._y}px`,
        whiteSpace: "nowrap",
        width: `${width - 6}px`,
      });
      hints.push(hint);
    };
    for (const field of fields) {
      const anchor = namedRange(field.anchor);
      if (anchor) {
        const merge = model.getMergedByCell(anchor.r1, anchor.c1) ?? anchor;
        addHint(merge.c1, merge.r1);
      }
    }
    const body = columns.length > 0 && namedRange(table.anchor);
    if (body) {
      for (const column of columns) {
        const col =
          namedRange(spreadsheetColumnAnchor(column.id))?.c1 ??
          body.c1 + column.offset;
        if (col < body.c1 || col > body.c2) {
          continue;
        }
        for (
          let row = body.r1;
          row <= Math.min(body.r2, frozenRow - 1);
          row += 1
        ) {
          addHint(col, row);
        }
        for (
          let row = Math.max(body.r1, frozenRow, visibleRange.r1);
          row <= Math.min(body.r2, visibleRange.r2);
          row += 1
        ) {
          addHint(col, row);
        }
      }
    }
    Object.assign(layer.style, {
      clipPath: `inset(${view.cellsTop}px 0 0 ${view.cellsLeft}px)`,
      height: `${canvas.clientHeight}px`,
      left: `${canvas.offsetLeft}px`,
      top: `${canvas.offsetTop}px`,
      width: `${canvas.clientWidth}px`,
    });
    layer.replaceChildren(...hints);
  };

  let frame;
  const schedule = () => {
    if (frame === undefined) {
      frame = host.requestAnimationFrame(() => {
        frame = undefined;
        render();
      });
    }
  };
  // Scroll, zoom, sheet switches and workbook mutations already repaint the grid.
  const prototype = Object.getPrototypeOf(sheet);
  const draw = prototype._drawCellsAndBorders;
  prototype._drawCellsAndBorders = function _drawCellsAndBorders(...args) {
    const result = draw.apply(this, args);
    if (!args[0] && book.getWorksheet() === this) {
      // The grid can scroll before the next animation frame paints new hints.
      layer.replaceChildren();
      schedule();
    }
    return result;
  };
  editor.asc_registerCallback("asc_onEditCell", schedule);
  host[installed] = true;
  host.addEventListener(
    "pagehide",
    () => {
      prototype._drawCellsAndBorders = draw;
      editor.asc_unregisterCallback("asc_onEditCell", schedule);
      host.cancelAnimationFrame(frame);
      layer.remove();
      host[installed] = false;
    },
    { once: true }
  );
  schedule();
  return true;
};
