import {
  buddhistDateFormat,
  dateSerial,
  spreadsheetBuddhistDate,
} from "../../server/src/documents/spreadsheets/calendar.ts";
import { spreadsheetValueHint } from "../../server/src/documents/spreadsheets/validation-message.ts";

const singleFragment = (fragments, text) => {
  const fragment = fragments[0].clone();
  fragment.setFragmentText(text);
  return [fragment];
};

export const installDateEntry = (host, matchesDate) => {
  const book = host.Asc.editor.wb;
  const editor = book.cellEditor;
  const { open: nativeOpen } = editor;
  const pending = new WeakMap();
  const prototype = Object.getPrototypeOf(book.getWorksheet());
  const store = prototype._saveCellValueAfterEdit;
  // The SDK checks validation after coercion and stores inside its own edit transaction.
  prototype._saveCellValueAfterEdit = function _saveCellValueAfterEdit(
    range,
    fragments,
    flags,
    isNotHistory,
    lockDraw
  ) {
    const format = pending.get(fragments);
    if (!format) {
      return store.call(this, range, fragments, flags, isNotHistory, lockDraw);
    }
    const { History } = host.AscCommon;
    History.Create_NewPoint();
    History.StartTransaction();
    try {
      // Defer the native paint so its text cache sees the Buddhist year format.
      const ok = store.call(this, range, fragments, flags, isNotHistory, true);
      if (ok) {
        range.setNumFormat(format);
        this.draw(lockDraw);
      }
      return ok;
    } finally {
      History.EndTransaction();
    }
  };
  const notice = new host.AscCommonExcel.CDataValidation();
  notice.errorTitle = "ข้อมูลไม่ถูกต้อง";
  notice.error = spreadsheetValueHint("date");
  editor.open = function open(options) {
    const sheet = book.getWorksheet();
    const { bbox } = options;
    const date = matchesDate(sheet, bbox);
    const { c1, r1 } = bbox;
    const date1904 = host.AscCommon.bDate1904;
    const range = date && sheet.model.getRange3(r1, c1, r1, c1);
    const existing =
      range && range.getType() === host.AscCommon.CellValueType.Number
        ? range.getNumberValue()
        : null;
    if (existing !== null && options.fragments.length) {
      try {
        options.fragments = singleFragment(
          options.fragments,
          spreadsheetBuddhistDate(existing, date1904)
        );
      } catch {
        // Keep invalid historical content visible for the owner to repair.
      }
    }
    const save = options.saveValueCallback;
    options.saveValueCallback = (fragments, flags, done) => {
      const targets = sheet.model.selectionRange.ranges;
      const bulk =
        flags?.ctrlKey &&
        (targets.length > 1 || !targets[0].isEqual(bbox)) &&
        (date || targets.some((target) => matchesDate(sheet, target)));
      if (!date && !bulk) {
        return save(fragments, flags, done);
      }
      const raw = host.AscCommonExcel.getFragmentsText(fragments);
      if (!bulk && !raw) {
        return save(fragments, flags, done);
      }
      if (!bulk) {
        let serial;
        try {
          serial = dateSerial(raw, date1904);
        } catch {
          /* Reject below without modifying the editing buffer. */
        }
        if (serial !== undefined) {
          const normalized = singleFragment(fragments, String(serial));
          pending.set(normalized, buddhistDateFormat(serial, raw.slice(6)));
          return save(normalized, flags, done);
        }
      }
      const errors = host.Asc.c_oAscError;
      const rule = (date && sheet.model.getDataValidation(c1, r1)) || notice;
      sheet.model.workbook.handlers.trigger(
        "asc_onError",
        errors.ID.DataValidate,
        errors.Level.NoCritical,
        rule
      );
      editor.setFocus(true);
      return false;
    };
    return nativeOpen.call(this, options);
  };
  return () => {
    editor.open = nativeOpen;
    prototype._saveCellValueAfterEdit = store;
  };
};
