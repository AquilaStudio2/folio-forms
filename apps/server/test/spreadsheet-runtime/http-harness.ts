// Requires the disposable ONLYOFFICE service configured in the test environment.
// No database client or storage implementation is imported.
import assert from "node:assert/strict";

import { Elysia } from "elysia";

import { spreadsheetBindingSchema } from "../../src/documents/spreadsheets/contract";
import {
  processSpreadsheet,
  registerSpreadsheetBuilderRoutes,
} from "../../src/documents/spreadsheets/engine";
import {
  extractSpreadsheetData,
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../../src/documents/spreadsheets/workbook";
import {
  fixtureBindings,
  fixtureWorkbook,
  mutatePart,
} from "../spreadsheet-unit/fixture";
import { descendants, workbookXml } from "./runtime-fixture";

const verifyRowValidation = async () => {
  const fields = [
    { address: "C101", key: "position", type: "text" },
    { address: "C103", key: "date", type: "date" },
    { address: "D103", key: "count", type: "number" },
    { address: "E103", key: "group", options: ["A", "B"], type: "dropdown" },
    { address: "F103", key: "confirmed", type: "boolean" },
    { address: "H103:I103", key: "signed", type: "date" },
  ];
  const bindings = spreadsheetBindingSchema.parse({
    fields: fields.map(({ address: _address, key, ...rule }) => ({
      ...rule,
      anchor: `folio_${key}`,
      id: `folio_${key}`,
      key,
      label: key,
    })),
    table: {
      anchor: "folio_body",
      columns: [
        {
          id: "folio_item",
          key: "item",
          label: "Item",
          offset: 0,
          type: "text",
        },
        {
          id: "folio_item_date",
          key: "day",
          label: "Item date",
          offset: 1,
          type: "date",
        },
      ],
      id: "folio_table",
      key: "items",
      label: "Items",
    },
    version: 1,
  });
  const original = mutatePart(
    fixtureWorkbook({
      cells: [
        { address: "B54", value: "Last item" },
        { address: "C54", value: 46_328 },
        { address: "C101", value: "Coordinator" },
        { address: "C103", value: 46_328 },
        { address: "D103", value: 7 },
        { address: "E103", value: "A" },
        { address: "F103", value: true },
        { address: "H103", value: 46_328 },
        { address: "K103", formula: "D103*2", value: 14 },
      ],
      merges: ["H103:I103"],
      names: {
        folio_body: "'Form'!$B$5:$C$54",
        ...Object.fromEntries(
          fields.map(({ address, key }) => [
            `folio_${key}`,
            `'Form'!${address}`,
          ])
        ),
      },
    }),
    "xl/worksheets/sheet1.xml",
    (xml) =>
      xml.replace(
        "</worksheet>",
        '<dataValidations count="1"><dataValidation type="whole" errorTitle="Native rule" sqref="J2" operator="greaterThan"><formula1>0</formula1></dataValidation></dataValidations></worksheet>'
      )
  );
  let { workbook } = await processSpreadsheet(original, { bindings });
  for (const [action, index, lastRow] of [
    ["insert", 50, 55],
    ["insert", 51, 56],
    ["delete", 51, 55],
    ["delete", 50, 54],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Each mutation starts from the saved workbook of the previous action.
    ({ workbook } = await processSpreadsheet(workbook, {
      bindings,
      rowChange: {
        action,
        bodyName: "folio_body",
        index,
        inputColumns: [0, 1],
      },
    }));
    const saved = workbookXml(workbook);
    const footer = 103 + lastRow - 54;
    assert.equal(
      saved.names.folio_body?.replaceAll("'", ""),
      `Form!$B$5:$C$${lastRow}`
    );
    assert.equal(
      saved.names.folio_position?.replaceAll("'", ""),
      `Form!C${footer - 2}`
    );
    assert.equal(saved.cell(`K${footer}`).formula, `D${footer}*2`);
    assert.equal(
      descendants(saved.sheet, "mergeCell")[0]?.attributes.ref,
      `H${footer}:I${footer}`
    );
    const rules = Object.fromEntries(
      [
        "date",
        "count",
        "group",
        "confirmed",
        "signed",
        "Item date",
        "Native rule",
      ].map((label) => [
        label,
        descendants(saved.sheet, "dataValidation")
          .filter((rule) =>
            label === "Native rule"
              ? rule.attributes.errorTitle === label
              : rule.attributes.errorTitle === "ข้อมูลไม่ถูกต้อง" &&
                rule.attributes.error?.endsWith(` · ช่อง: ${label}`)
          )
          .flatMap((rule) => [
            rule.attributes.sqref ?? descendants(rule, "sqref")[0]?.text,
          ]),
      ])
    );
    assert.deepEqual(rules, {
      "Item date": [`C5:C${lastRow}`],
      "Native rule": ["J2"],
      confirmed: [`F${footer}:F${footer}`],
      count: [`D${footer}:D${footer}`],
      date: [`C${footer}:C${footer}`],
      group: [`E${footer}:E${footer}`],
      signed: [`H${footer}:I${footer}`],
    });
    const bytes = readSpreadsheetWorkbook(workbook);
    const contract = resolveSpreadsheetContract(bindings, bytes);
    const { data, errors, rowIndices } = extractSpreadsheetData(
      bytes,
      contract,
      true
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(rowIndices, [49]);
    assert.deepEqual(data, {
      confirmed: true,
      count: 7,
      date: "2026-11-02",
      group: "A",
      items: [{ day: "2026-11-02", item: "Last item" }],
      position: "Coordinator",
      signed: "2026-11-02",
    });
  }
};

const verifyWorkbook = async () => {
  const bindings = fixtureBindings();
  const [agency] = bindings.fields;
  if (!agency) {
    throw new Error("Missing fixture agency");
  }
  agency.type = "dropdown";
  agency.options = [
    "Comma,value",
    "Semi;colon",
    ...Array.from({ length: 300 }, (_, index) => `Option ${index}`),
  ];
  const fixture = mutatePart(
    fixtureWorkbook(),
    "xl/worksheets/sheet1.xml",
    (xml) => xml.replace("<f>A4*2</f><v>0</v>", "<f>A4*2</f><v>999</v>")
  );
  const result = await processSpreadsheet(fixture, {
    bindings,
    pdf: true,
    values: [{ address: "A4", value: 3 }],
  });
  const actual = workbookXml(result.workbook);
  assert.equal(actual.cell("D4").value, "6");
  assert.equal(actual.cell("D4").formula, "A4*2");
  assert.equal(new TextDecoder().decode(result.pdf?.subarray(0, 5)), "%PDF-");
  const inserted = await processSpreadsheet(result.workbook, {
    bindings,
    rowChange: {
      action: "insert",
      bodyName: "folio_body",
      index: 1,
      inputColumns: [0, 1, 2],
    },
  });
  const grown = workbookXml(inserted.workbook);
  assert.equal(grown.names.folio_body?.replaceAll("'", ""), "Form!$A$4:$D$9");
  assert.equal(grown.cell("A4").value, "3");
  assert.equal(grown.cell("A5").value, undefined);
  assert.equal(grown.cell("D5").formula, "A5*2");
  assert.equal(grown.cell("D5").value, "0");
  const helper = grown.parse("xl/worksheets/folio-options.xml");
  assert.deepEqual(
    descendants(helper, "t").map((node) => node.text),
    [...agency.options, "TRUE", "FALSE"]
  );
  assert.equal(
    descendants(grown.parse("xl/workbook.xml"), "sheet").find(
      (sheet) => sheet.attributes.name === "_folio_options"
    )?.attributes.state,
    "veryHidden"
  );
  assert.equal(
    descendants(grown.sheet, "dataValidation").find(
      (rule) => rule.attributes.sqref === "B4:B9"
    )?.attributes.type,
    "list"
  );
};

const app = new Elysia();
registerSpreadsheetBuilderRoutes(app);
app.listen({ hostname: "0.0.0.0", port: 18_183 });
try {
  await (process.argv[2] === "row-validation"
    ? verifyRowValidation()
    : verifyWorkbook());
  process.stdout.write("real HTTP builder passed\n");
} finally {
  await app.stop();
}
