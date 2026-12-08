import { spreadsheetColumnAnchor } from "./spreadsheet-columns.js";
import { installDateEntry } from "./spreadsheet-date-entry.js";
import { installSpreadsheetDropdownGuard } from "./spreadsheet-dropdown-guard.js";

const installed = Symbol.for("folio.spreadsheet-dropdown");
const isChoice = (field) =>
  field.type === "dropdown" || field.type === "boolean";
const isEditable = (field) =>
  !field.computed && !field.source && !field.attachment && !field.unbound;
const intersects = (a, b) =>
  a.r1 <= b.r2 && b.r1 <= a.r2 && a.c1 <= b.c2 && b.c1 <= a.c2;
const sameRange = (a, b) =>
  a && b && a.r1 === b.r1 && a.c1 === b.c1 && a.r2 === b.r2 && a.c2 === b.c2;

const fieldResolver = (bindings, getRangeByRef, matches) => {
  const accepts = (field) => isEditable(field) && matches(field);
  const fields = bindings.fields.filter(accepts);
  const { table } = bindings;
  const columns = table?.columns.filter(accepts) ?? [];
  if (!fields.length && !columns.length) {
    return null;
  }

  return (view, range) => {
    const sheet = view.model;
    const namedRange = (anchor) => {
      const name = sheet.workbook.getDefinesNames(anchor, sheet.getId());
      if (!name?.ref) {
        return null;
      }
      const ranges = getRangeByRef(name.ref, sheet, true, true);
      return ranges.length === 1 && ranges[0]?.worksheet === sheet
        ? ranges[0].bbox
        : null;
    };
    const protectedSheet = sheet.getSheetProtection();
    const editable = (col, row) =>
      !protectedSheet || !sheet.getLockedCell(col, row);
    for (const field of fields) {
      const anchor = namedRange(field.anchor);
      if (!anchor) {
        continue;
      }
      const { c1, r1 } = anchor;
      const merged = sheet.getMergedByCell(r1, c1) ?? {
        c1,
        c2: c1,
        r1,
        r2: r1,
      };
      if (intersects(range, merged) && editable(c1, r1)) {
        return field.type;
      }
    }
    const body = columns.length ? namedRange(table.anchor) : null;
    if (!body || !intersects(range, body)) {
      return false;
    }
    for (const column of columns) {
      const anchor = namedRange(spreadsheetColumnAnchor(column.id));
      const col = anchor?.c1 ?? body.c1 + column.offset;
      if (col < body.c1 || col > body.c2 || col < range.c1 || col > range.c2) {
        continue;
      }
      for (
        let row = Math.max(body.r1, range.r1);
        row <= Math.min(body.r2, range.r2);
        row += 1
      ) {
        if (editable(col, row)) {
          return column.type;
        }
      }
    }
    return false;
  };
};

const installGuards = (host, editor, choice, date) => {
  if (date && !editor.wb.cellEditor?.open) {
    return null;
  }
  const stopGrid = installSpreadsheetDropdownGuard(
    editor,
    choice,
    date ?? undefined
  );
  if (!stopGrid) {
    return null;
  }
  const stopDate = date && installDateEntry(host, date);
  return () => {
    stopGrid();
    stopDate?.();
  };
};

const sameOriginEditor = (pluginWindow, host) => {
  try {
    return host !== pluginWindow &&
      host.location.origin === pluginWindow.location.origin
      ? host.Asc?.editor
      : null;
  } catch {
    return null;
  }
};

export const installSpreadsheetDropdown = (pluginWindow, bindings) => {
  const editorWindow = pluginWindow.parent;
  const editor = sameOriginEditor(pluginWindow, editorWindow);
  if (!editor || !bindings) {
    return false;
  }
  const workbook = editor?.wb;
  const controller = workbook?.controller;
  const element = controller?.element;
  const sdk = editorWindow.AscCommonExcel;
  const pointerEvent = editorWindow.AscCommon?.getPtrEvtName;
  if (!element || !sdk?.getRangeByRef || !sdk.c_oTargetType || !pointerEvent) {
    return false;
  }
  if (editorWindow[installed]) {
    return true;
  }
  const choice = fieldResolver(bindings, sdk.getRangeByRef, isChoice);
  const matchesDate = fieldResolver(
    bindings,
    sdk.getRangeByRef,
    (field) => field.type === "date"
  );
  const matchesDropdown = choice ?? (() => false);
  if (!choice && !matchesDate) {
    return true;
  }

  let press;
  let frame;
  let nativeMenus = 0;
  const onNativeMenu = () => {
    nativeMenus += 1;
  };
  const cancel = () => {
    press = null;
    editorWindow.cancelAnimationFrame(frame);
  };
  const hitCell = (view, event) => {
    const { x, y } = controller._getCoordinates(event);
    const hit = view.getCursorTypeFromXY(x, y);
    if (event.pointerType === "touch" && hit.isDataValidation) {
      return view.getActiveCell();
    }
    if (hit.target !== sdk.c_oTargetType.Cells || hit.row < 0 || hit.col < 0) {
      return null;
    }
    const { col, row } = hit;
    return (
      view.model.getMergedByCell(row, col) ?? {
        c1: col,
        c2: col,
        r1: row,
        r2: row,
      }
    );
  };
  const down = (event) => {
    cancel();
    if (
      !element.contains(event.target) ||
      event.button !== 0 ||
      event.isPrimary === false ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    if (!workbook.canEdit() || controller.getSelectionDialogMode()) {
      return;
    }
    const view = workbook.getWorksheet();
    const range = hitCell(view, event);
    if (range && !sameRange(range, view.getActiveCell())) {
      // The stock validation menu ignores the first canvas click after opening.
      const menu =
        editorWindow.SSE.getController("DocumentHolder").documentHolder
          .entriesMenu;
      if (menu.isVisible()) {
        menu.hide();
      }
    }
    if (range && matchesDropdown(view, range)) {
      press = {
        id: event.pointerId,
        nativeMenus,
        range,
        startedAt: event.timeStamp,
        touch: event.pointerType === "touch",
        view,
        x: event.clientX,
        y: event.clientY,
      };
    }
  };
  const moved = (event) =>
    press &&
    (Math.abs(press.x - event.clientX) > 5 ||
      Math.abs(press.y - event.clientY) > 5);
  const move = (event) => {
    if (press?.id === event.pointerId && moved(event)) {
      cancel();
    }
  };
  const up = (event) => {
    if (!press || press.id !== event.pointerId) {
      return;
    }
    const gesture = press;
    const dragged = moved(event);
    press = null;
    if (
      dragged ||
      !element.contains(event.target) ||
      (gesture.touch && event.timeStamp - gesture.startedAt >= 500)
    ) {
      return;
    }
    // Let ONLYOFFICE complete selection and close any previous menu first.
    frame = editorWindow.requestAnimationFrame(() => {
      const view = workbook.getWorksheet();
      if (
        view !== gesture.view ||
        !workbook.canEdit() ||
        workbook.getCellEditMode() ||
        gesture.nativeMenus !== nativeMenus ||
        !matchesDropdown(view, gesture.range)
      ) {
        return;
      }
      if (
        gesture.touch &&
        !sameRange(view.getActiveCell(), gesture.range) &&
        !view.model.getSheetProtection(
          editorWindow.Asc.c_oAscSheetProtectType.selectUnlockedCells
        )
      ) {
        // Desktop Chromium can emit a touch tap without updating spreadsheet selection.
        const { c1, c2, r1, r2 } = gesture.range;
        view.setSelection(new editorWindow.Asc.Range(c1, r1, c2, r2), true);
        controller.gotFocus(true);
      }
      if (sameRange(view.getActiveCell(), gesture.range)) {
        controller.handlers.trigger("onDataValidation");
      }
    });
  };
  const listeners = [
    [editorWindow, pointerEvent("down"), down],
    [editorWindow, pointerEvent("move"), move],
    [editorWindow, pointerEvent("up"), up],
    [editorWindow, "pointercancel", cancel],
    [editorWindow, "contextmenu", cancel],
  ];
  const stop = installGuards(
    editorWindow,
    editor,
    matchesDropdown,
    matchesDate
  );
  if (!stop) {
    return false;
  }
  const teardown = () => {
    cancel();
    for (const [target, event, listener] of listeners) {
      target.removeEventListener(event, listener, true);
    }
    editor.asc_unregisterCallback("asc_onValidationListMenu", onNativeMenu);
    stop();
    editorWindow[installed] = undefined;
  };
  for (const [target, event, listener] of listeners) {
    target.addEventListener(event, listener, true);
  }
  editor.asc_registerCallback("asc_onValidationListMenu", onNativeMenu);
  editorWindow.addEventListener("pagehide", teardown, { once: true });
  editorWindow[installed] = teardown;
  return true;
};
