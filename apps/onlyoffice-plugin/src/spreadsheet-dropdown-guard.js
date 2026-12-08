export const installSpreadsheetDropdownGuard = (
  editor,
  intersectsDropdown,
  intersectsDate = () => false
) => {
  const workbook = editor.wb;
  const worksheet = workbook?.getWorksheet();
  const host = workbook?.element?.ownerDocument.defaultView;
  if (!worksheet || !host) {
    return false;
  }

  const view = Object.getPrototypeOf(worksheet);
  const cleanOptions = host.Asc.c_oAscCleanOptions;
  const selector = host.Asc.c_oAscPopUpSelectorType;
  const clipboard = host.AscCommonExcel.g_clipboardExcel;
  const pasteData = clipboard?.pasteData;
  const warnDatePaste = () =>
    host.Common.UI.warning({
      msg: "กรุณาวางวันที่ทีละช่องในรูปแบบ dd/mm/yyyy เช่น 08/12/2569",
    });
  const warnDateDrag = () =>
    host.Common.UI.warning({
      msg: "ไม่สามารถลากเติมหรือย้ายช่องวันที่ได้ กรุณากรอกวันที่ในรูปแบบ dd/mm/yyyy เช่น 08/12/2569",
    });
  const onActiveDropdown = (book) => {
    const sheet = book.getWorksheet();
    return (
      !sheet.isSelectOnShape &&
      intersectsDropdown(sheet, sheet.getActiveCell(0, 0, false))
    );
  };
  const onSelectedDropdown = (sheet) =>
    !sheet.isSelectOnShape &&
    sheet.model.selectionRange.ranges.some((range) =>
      intersectsDropdown(sheet, range)
    );

  const edit = workbook._onEditCell;
  const insert = workbook.insertInCellEditor;
  const autocomplete = workbook.showAutoComplete;
  const protectedFromCut = workbook.isProtectedFromCut;
  const selectionInfo = view.setSelectionInfo;
  const fill = view.applyFillHandle;
  const move = view.moveRangeHandle;
  const cut = view.applyCutRange;

  const pasteGridData = function pasteGridData(
    sheet,
    format,
    raw,
    data2,
    text,
    special,
    hideButton,
    pasteAll,
    done
  ) {
    if (
      !special &&
      !workbook.getCellEditMode() &&
      !sheet.isSelectOnShape &&
      !sheet.getSelectionDialogMode() &&
      format === host.AscCommon.c_oAscClipboardDataFormat.Text &&
      typeof raw === "string" &&
      raw.length > 0 &&
      !/[\t\r\n]/u.test(raw)
    ) {
      const active = sheet.getActiveCell();
      const [selected] = sheet.model.selectionRange.ranges;
      if (
        sheet.model.selectionRange.ranges.length === 1 &&
        selected.c1 === active.c1 &&
        selected.c2 === active.c2 &&
        selected.r1 === active.r1 &&
        selected.r2 === active.r2 &&
        intersectsDate(sheet, active)
      ) {
        // Pass raw text into the Date commit guard before SDK coercion.
        const options = new host.AscCommonExcel.CEditorEnterOptions();
        options.newText = raw;
        return workbook._onEditCell(options, () =>
          workbook.cellEditor.close(true, done)
        );
      }
    }
    return pasteData.call(
      this,
      sheet,
      format,
      raw,
      data2,
      text,
      special,
      hideButton,
      pasteAll,
      done
    );
  };
  if (pasteData) {
    clipboard.pasteData = pasteGridData;
  }

  workbook._onEditCell = function _onEditCell(...args) {
    if (onActiveDropdown(this)) {
      if (this.input?.isFocused) {
        this._blurCellEditor();
      }
      return;
    }
    return edit.apply(this, args);
  };
  workbook.insertInCellEditor = function insertInCellEditor(
    value,
    type,
    ...args
  ) {
    // The native validation menu commits with None; formula tools use other types.
    const fieldType = onActiveDropdown(this);
    if (fieldType === "boolean" && type === selector.None) {
      // ONLYOFFICE returns inline choices as strings and helper choices as CCellValue.
      const choice = typeof value === "string" ? value : value?.text;
      if (choice === "TRUE" || choice === "FALSE") {
        const cell = new host.AscCommonExcel.CCellValue();
        cell.type = host.AscCommon.CellValueType.Bool;
        cell.number = Number(choice === "TRUE");
        return insert.call(this, cell, type, ...args);
      }
    }
    if (type === selector.None || !fieldType) {
      return insert.call(this, value, type, ...args);
    }
  };
  workbook.showAutoComplete = function showAutoComplete(...args) {
    if (!onActiveDropdown(this)) {
      return autocomplete.apply(this, args);
    }
  };
  workbook.isProtectedFromCut = function isProtectedFromCut(...args) {
    return (
      (host.AscCommon.g_clipboardBase.bCut &&
        onSelectedDropdown(this.getWorksheet())) ||
      protectedFromCut.apply(this, args)
    );
  };
  const clearsContents = new Set([
    cleanOptions.All,
    cleanOptions.Text,
    cleanOptions.Formula,
  ]);
  view.setSelectionInfo = function setSelectionInfo(property, value, ...args) {
    if (
      property === "empty" &&
      clearsContents.has(value) &&
      onSelectedDropdown(this)
    ) {
      return false;
    }
    if (property !== "paste" || value.onlyImages) {
      return selectionInfo.call(this, property, value, ...args);
    }
    // Use the SDK's parsed destination, not the pre-paste selection or clipboard text.
    const helper = this.cellPasteHelper;
    const check = helper.checkPastedRange;
    let blocked = false;
    let blockedDate = false;
    helper.checkPastedRange = (data) => {
      const ranges = check.call(helper, data);
      if (!ranges) {
        return ranges;
      }
      const destinations = Array.isArray(ranges) ? ranges : [ranges];
      blockedDate = destinations.some((range) => intersectsDate(this, range));
      blocked =
        blockedDate ||
        destinations.some((range) => intersectsDropdown(this, range));
      if (blocked) {
        return false;
      }
      return ranges;
    };
    try {
      return selectionInfo.call(this, property, value, ...args);
    } finally {
      delete helper.checkPastedRange;
      if (blocked) {
        const processor = host.AscCommonExcel.g_clipboardExcel.pasteProcessor;
        const finishPaste = processor.pasteCallBack;
        processor.pasteCallBack = null;
        host.AscCommon.g_specialPasteHelper.Paste_Process_End();
        finishPaste?.(false);
        if (blockedDate) {
          warnDatePaste();
        }
      }
    }
  };
  view.applyFillHandle = function applyFillHandle(x, y, ctrl, noDraw, done) {
    const target = this.activeFillHandle;
    // Backward fills can put the cursor (c2/r2) before the origin.
    const dateFill =
      target &&
      intersectsDate(this, {
        c1: Math.min(target.c1, target.c2),
        c2: Math.max(target.c1, target.c2),
        r1: Math.min(target.r1, target.r2),
        r2: Math.max(target.r1, target.r2),
      });
    if (dateFill || (target && intersectsDropdown(this, target))) {
      this.cleanFillHandleProps(noDraw);
      done?.(false);
      if (dateFill) {
        warnDateDrag();
      }
      return;
    }
    return fill.call(this, x, y, ctrl, noDraw, done);
  };
  view.applyCutRange = function applyCutRange(from, to, destination) {
    if (intersectsDate(this, from) || intersectsDate(destination || this, to)) {
      warnDateDrag();
      return;
    }
    return cut.call(this, from, to, destination);
  };
  view.moveRangeHandle = function moveRangeHandle(
    from,
    to,
    copy,
    destination,
    done
  ) {
    const dateMove =
      (!copy && intersectsDate(this, from)) ||
      intersectsDate(destination || this, to);
    if (
      dateMove ||
      (!copy && intersectsDropdown(this, from)) ||
      intersectsDropdown(destination || this, to)
    ) {
      (destination || this)._cleanSelectionMoveRange();
      done?.(false);
      if (dateMove) {
        warnDateDrag();
      }
      return;
    }
    return move.call(this, from, to, copy, destination, done);
  };
  return () => {
    if (pasteData) {
      clipboard.pasteData = pasteData;
    }
    workbook._onEditCell = edit;
    workbook.insertInCellEditor = insert;
    workbook.showAutoComplete = autocomplete;
    workbook.isProtectedFromCut = protectedFromCut;
    view.setSelectionInfo = selectionInfo;
    view.applyFillHandle = fill;
    view.applyCutRange = cut;
    view.moveRangeHandle = move;
  };
};
