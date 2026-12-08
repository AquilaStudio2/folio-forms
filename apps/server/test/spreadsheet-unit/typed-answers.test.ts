import { expect, test } from "bun:test";
import assert from "node:assert/strict";

import { extractTypedSpreadsheetAnswers } from "../../src/documents/spreadsheets/typed-answers";
import { attachmentSlotKey } from "../../src/responses/attachment-data";
import { fixtureBindings, fixtureWorkbook } from "./fixture";

test("extracts Buddhist leap dates in both Excel epochs and preserves sparse typed answers", () => {
  const bindings = fixtureBindings();
  const note = bindings.table?.columns.find((column) => column.key === "note");
  assert.ok(note);
  note.type = "date";
  for (const [date1904, serial] of [
    [false, 45_351],
    [true, 43_889],
  ] as const) {
    const bytes = fixtureWorkbook({
      cells: [
        { address: "A1", value: "001" },
        { address: "D1", value: serial },
        { address: "A7", value: 0 },
        { address: "B7", value: false },
        { address: "C7", value: serial },
        { address: "D7", formula: "A7*2", value: 0 },
      ],
      date1904,
    });
    expect(extractTypedSpreadsheetAnswers(bytes, bindings, true)).toEqual({
      data: {
        activities: [
          { active: false, note: "29/02/2567", quantity: 0, total: 0 },
        ],
        agency: "001",
        date: "29/02/2567",
      },
      errors: [],
      rowIndices: [3],
    });
  }
});

test("combines strict and required errors without duplicate addresses or raw values", () => {
  const bindings = fixtureBindings();
  for (const date of [60, "2024-02-29", "29/02/2568"]) {
    const bytes = fixtureWorkbook({
      cells: [
        { address: "D1", value: date },
        { address: "A4", value: "raw-not-a-number" },
        { address: "B4", value: false },
        { address: "C4", value: "note" },
        { address: "D4", formula: "1/0", type: "e", value: "#DIV/0!" },
      ],
    });
    const draft = extractTypedSpreadsheetAnswers(bytes, bindings);
    const submit = extractTypedSpreadsheetAnswers(bytes, bindings, true);
    expect(draft.errors.map(({ address }) => address).toSorted()).toEqual([
      "A4",
      "D1",
      "D4",
    ]);
    expect(submit.errors.map(({ address }) => address).toSorted()).toEqual([
      "A1",
      "A4",
      "D1",
      "D4",
    ]);
    expect(JSON.stringify(submit.errors)).not.toContain("raw-not-a-number");
    expect(JSON.stringify(submit.errors)).not.toContain("#DIV/0!");
  }
});

test("keeps a selected attachment-only row and applies submit requiredness to it", () => {
  const bindings = fixtureBindings();
  const note = bindings.table?.columns.find((column) => column.key === "note");
  assert.ok(note);
  note.attachment = { category: null, mode: "legacy" };
  const bytes = fixtureWorkbook({
    cells: [
      { address: "A1", value: "Agency" },
      { address: "B8", value: false },
      { address: "D8", formula: "A8*2", value: 0 },
    ],
  });
  const selected = new Set([attachmentSlotKey(note.id, 4)]);
  expect(
    extractTypedSpreadsheetAnswers(bytes, bindings, false, {}, selected)
  ).toEqual({
    data: {
      activities: [{ active: false, note: null, quantity: null, total: 0 }],
      agency: "Agency",
      date: null,
    },
    errors: [],
    rowIndices: [4],
  });
  expect(
    extractTypedSpreadsheetAnswers(
      bytes,
      bindings,
      true,
      {},
      selected
    ).errors.map(({ address }) => address)
  ).toEqual(["A8"]);
});
