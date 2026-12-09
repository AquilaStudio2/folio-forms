// Synthetic Local acceptance only: SQLite pairs workbook bytes with answers, never the application DB.
import { Database } from "bun:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { spreadsheetBuddhistDate } from "../../src/documents/spreadsheets/calendar";
import { decorateSpreadsheetCheckboxes } from "../../src/documents/spreadsheets/checkbox-export";
import {
  spreadsheetBindingSchema,
  spreadsheetColumnName,
} from "../../src/documents/spreadsheets/contract";
import { protectSpreadsheet } from "../../src/documents/spreadsheets/protection";
import { extractTypedSpreadsheetAnswers } from "../../src/documents/spreadsheets/typed-answers";
import { projectTypedSpreadsheet } from "../../src/documents/spreadsheets/typed-projection";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../../src/documents/spreadsheets/workbook";
import { fixtureWorkbook, mutatePart } from "../spreadsheet-unit/fixture";
import { SpreadsheetRuntime } from "./runtime-fixture";

const { join } = path;
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const port = 18_185;
const host = `http://localhost:${port}`;
const office = "http://localhost:8081";
const secret = process.env.LOCAL_ONLYOFFICE_JWT;
if (!secret) {
  throw new Error("Set LOCAL_ONLYOFFICE_JWT from the local test container");
}
const directory = mkdtempSync(join(tmpdir(), "folio-controlled-entry-"));
const local = new Database(join(directory, "synthetic.sqlite"));
local.run(
  "CREATE TABLE draft (revision INTEGER PRIMARY KEY, workbook BLOB NOT NULL, answers TEXT NOT NULL)"
);
const latest = local.query<
  { workbook: Uint8Array; answers: string; revision: number },
  []
>(
  "SELECT workbook, answers, revision FROM draft ORDER BY revision DESC LIMIT 1"
);
const draft = () => {
  const row = latest.get();
  if (!row) {
    throw new Error("Missing local draft");
  }
  return row;
};
const bindings = spreadsheetBindingSchema.parse({
  fields: [
    {
      anchor: "folio_note",
      id: "folio_note",
      key: "note",
      label: "หมายเหตุ",
      type: "text",
    },
    {
      anchor: "folio_date",
      id: "folio_date",
      key: "date",
      label: "วันที่",
      type: "date",
    },
    {
      anchor: "folio_list",
      id: "folio_list",
      key: "result",
      label: "ผลติดตาม",
      options: ["รายงาน", "ไม่รายงาน"],
      type: "dropdown",
    },
    {
      anchor: "folio_bool",
      id: "folio_bool",
      key: "approved",
      label: "ยืนยัน",
      type: "boolean",
    },
  ],
  table: {
    anchor: "folio_body",
    columns: [
      {
        id: "folio_number",
        key: "quantity",
        label: "จำนวน",
        offset: 0,
        type: "number",
      },
      {
        id: "folio_check",
        key: "checked",
        label: "ตรวจแล้ว",
        offset: 1,
        type: "boolean",
      },
    ],
    id: "folio_table",
    key: "lines",
    label: "รายการ",
  },
  version: 1,
});
const template = mutatePart(
  fixtureWorkbook({
    cells: [
      { address: "A1", value: "ข้อความเดิม" },
      { address: "A2", value: 46_364 },
      { address: "B2", value: "รายงาน" },
      { address: "A5", value: 1 },
      { address: "D5", formula: "YEAR(A2)", value: 2026 },
    ],
    merges: ["A1:B1"],
    names: {
      folio_body: "'Form'!$A$5:$B$6",
      folio_bool: "'Form'!$C$2",
      folio_date: "'Form'!$A$2",
      folio_list: "'Form'!$B$2",
      folio_note: "'Form'!$A$1:$B$1",
    },
  }),
  "xl/worksheets/sheet1.xml",
  (xml) =>
    xml.replace(
      "<sheetData>",
      '<cols><col min="1" max="4" width="24" customWidth="1"/></cols><sheetData>'
    )
);
const contract = resolveSpreadsheetContract(
  bindings,
  readSpreadsheetWorkbook(template)
);
const protectedTemplate = protectSpreadsheet(template, contract);
const initial = projectTypedSpreadsheet(protectedTemplate, bindings, [
  { fieldId: "folio_date", rowIndex: null, value: "08/12/2569" },
]);
const store = local.query(
  "INSERT INTO draft (revision, workbook, answers) VALUES (?, ?, ?)"
);
const initialAnswers = extractTypedSpreadsheetAnswers(initial, bindings);
if (initialAnswers.errors.length) {
  throw new Error("Invalid synthetic fixture");
}
store.run(1, initial, JSON.stringify(initialAnswers.data));
let revision = 1;
const snapshots = new Map<string, Uint8Array>();
const contents = await Bun.build({
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  entrypoints: [
    join(import.meta.dir, "../../../web/test/controlled-workbook-local.tsx"),
  ],
  minify: true,
  target: "browser",
});
const [client] = contents.outputs;
if (!contents.success || !client) {
  throw new AggregateError(contents.logs, "Local UI build failed");
}
const script = await client.text();
const runtime = new SpreadsheetRuntime();
await runtime.start();
let projecting = false;
const stop = async () => {
  await runtime.stop();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const state = (bytes: Uint8Array) => {
  const workbook = readSpreadsheetWorkbook(bytes);
  const current = resolveSpreadsheetContract(bindings, workbook);
  const slot = (
    field:
      | (typeof current.fields)[number]
      | NonNullable<typeof current.table>["columns"][number],
    address: string,
    rowIndex: number | null
  ) => {
    const cell = workbook.cells.get(address);
    const value = cell?.value ?? (field.type === "boolean" ? false : null);
    return {
      address,
      field: {
        id: field.id,
        label: field.label,
        options: field.options,
        type: field.type,
      },
      rowIndex,
      value:
        field.type === "date" && typeof value === "number"
          ? spreadsheetBuddhistDate(value, workbook.date1904)
          : value,
    };
  };
  const cells = current.fields.map((field) => {
    const r = current.locations[field.anchor];
    if (!r) {
      throw new Error(`Missing anchor: ${field.anchor}`);
    }
    return slot(
      field,
      `${spreadsheetColumnName(r.firstColumn)}${r.firstRow + 1}`,
      null
    );
  });

  if (current.table) {
    const r = current.locations[current.table.anchor];
    if (!r) {
      throw new Error(`Missing anchor: ${current.table.anchor}`);
    }
    for (let row = r.firstRow; row <= r.lastRow; row += 1) {
      for (const field of current.table.columns) {
        cells.push(
          slot(
            field,
            `${spreadsheetColumnName(r.firstColumn + field.offset)}${row + 1}`,
            row
          )
        );
      }
    }
  }
  const key = randomUUID();
  snapshots.set(key, bytes);
  const oldest = snapshots.keys().next();
  if (snapshots.size > 8 && !oldest.done) {
    snapshots.delete(oldest.value);
  }
  const config = {
    document: {
      fileType: "xlsx",
      key,
      permissions: {
        comment: false,
        download: false,
        edit: false,
        review: false,
      },
      title: "Folio Local.xlsx",
      url: `http://host.docker.internal:${port}/snapshot/${key}`,
    },
    documentType: "cell",
    editorConfig: {
      customization: { compactToolbar: true },
      lang: "en",
      mode: "view",
      user: { id: "local-synthetic", name: "Local" },
    },
    height: "100%",
    type: "desktop",
    width: "100%",
  };
  const signed = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ ...config, exp: Math.floor(Date.now() / 1000) + 300 })}`;
  return {
    cells,
    revision,
    viewer: {
      ...config,
      token: `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`,
    },
  };
};
const editRequest = z.strictObject({
  edits: z.array(
    z.strictObject({
      fieldId: z.string(),
      rowIndex: z.number().int().nonnegative().nullable(),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    })
  ),
  revision: z.number().int().positive(),
});

const change = async (req: Request, url: URL) => {
  if (
    req.headers.get("Origin") !== host ||
    req.headers.get("Content-Type") !== "application/json"
  ) {
    return new Response(null, { status: 403 });
  }
  try {
    const input = editRequest.safeParse(await req.json());
    if (!input.success) {
      return new Response("คำขอไม่ถูกต้อง", { status: 422 });
    }
    const { revision: base, edits } = input.data;
    if (base !== revision) {
      return new Response("ร่างเปลี่ยนแล้ว ยังไม่ได้บันทึก", { status: 409 });
    }
    if (projecting) {
      return new Response("กำลังสร้างเอกสาร โปรดลองอีกครั้ง", { status: 409 });
    }
    const projected = projectTypedSpreadsheet(
      draft().workbook,
      bindings,
      edits
    );
    projecting = true;
    let bytes: Uint8Array;
    try {
      await runtime.write("input.xlsx", projected);
      const outputName = `${randomUUID()}.xlsx`;
      await runtime.runJob("input.xlsx", { outputName });
      bytes = await runtime.read(outputName);
    } finally {
      projecting = false;
    }
    if (url.pathname === "/draft") {
      const { data, errors } = extractTypedSpreadsheetAnswers(bytes, bindings);
      if (errors.length) {
        return new Response(errors.map((error) => error.address).join(", "), {
          status: 422,
        });
      }
      store.run(revision + 1, bytes, JSON.stringify(data));
      revision += 1;
    }
    return Response.json(state(bytes));
  } catch (error) {
    return new Response(
      error instanceof Error ? error.message : "ข้อมูลไม่ถูกต้อง",
      { status: 422 }
    );
  }
};
Bun.serve({
  fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname.startsWith("/snapshot/")) {
      const bytes = snapshots.get(url.pathname.slice("/snapshot/".length));
      return bytes
        ? new Response(Buffer.from(bytes), {
            headers: {
              "Content-Type":
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            },
          })
        : new Response(null, { status: 404 });
    }
    if (url.origin !== host) {
      return new Response(null, { status: 403 });
    }
    if (req.method === "GET" && url.pathname === "/answers") {
      return new Response(draft().answers, {
        headers: {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/download") {
      return new Response(
        Buffer.from(decorateSpreadsheetCheckboxes(draft().workbook, bindings)),
        {
          headers: {
            "Cache-Control": "no-store",
            "Content-Disposition": 'attachment; filename="folio-local.xlsx"',
            "Content-Type":
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        }
      );
    }
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(
        `<!doctype html><html lang="th"><meta charset="utf-8"><title>Folio Local</title><div id="root"></div><script src="${office}/web-apps/apps/api/documents/api.js"></script><script type="module" src="/client.js"></script></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }
    if (req.method === "GET" && url.pathname === "/client.js") {
      return new Response(script, {
        headers: { "Content-Type": "text/javascript" },
      });
    }
    if (req.method === "GET" && url.pathname === "/draft") {
      return Response.json(state(draft().workbook), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (
      req.method === "POST" &&
      ["/draft", "/preview"].includes(url.pathname)
    ) {
      return change(req, url);
    }
    return new Response(null, { status: 404 });
  },
  hostname: "127.0.0.1",
  maxRequestBodySize: 1024 * 64,
  port,
});
console.log(`Local synthetic workbook: ${host} (${directory})`);
