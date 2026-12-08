import { expect, test } from "bun:test";

import { installSpreadsheetValidationDialog } from "../src/spreadsheet-validation-dialog.js";

test("coalesces pending native validation alerts without swallowing a retry or other errors", () => {
  const validation = -45;
  const unrelated = -1;
  const rule = {};
  const timers = [];
  const alerts = [];
  const location = { origin: "http://localhost" };
  const handlers = {
    trigger(event, id, level, data) {
      timers.push(() => alerts.push({ data, event, id, level }));
    },
  };
  const parent = {
    Asc: {
      c_oAscError: {
        ID: { DataValidate: validation },
        Level: { NoCritical: 0 },
      },
      editor: { wbModel: { handlers } },
    },
    location,
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Native alert scheduling is callback-based.
    setTimeout: (callback) => timers.push(callback),
  };
  const emit = (id) => handlers.trigger("asc_onError", id, 0, rule);
  const flush = () => {
    for (const timer of timers.splice(0)) {
      timer();
    }
  };

  installSpreadsheetValidationDialog({ location, parent });
  emit(validation);
  emit(validation);
  emit(unrelated);
  flush();
  expect(alerts).toEqual([
    { data: rule, event: "asc_onError", id: validation, level: 0 },
    { data: rule, event: "asc_onError", id: unrelated, level: 0 },
  ]);

  // The next attempt after dismissing the first alert must reach native UI again.
  alerts.shift();
  emit(validation);
  flush();
  expect(alerts.at(-1)).toEqual({
    data: rule,
    event: "asc_onError",
    id: validation,
    level: 0,
  });
});
