import { prisma } from "@onlyoffice/db";

import { spreadsheetBindingSchema } from "../../src/documents/spreadsheets/contract";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
  XLSX_CONTENT_TYPE,
} from "../../src/documents/spreadsheets/workbook";
import { spreadsheetManifestFieldData } from "../../src/forms/spreadsheet-fields";
import { putObject } from "../../src/storage";
import { fixtureWorkbook, mutatePart } from "../spreadsheet-unit/fixture";
import { createCredentialFixture } from "./http";

const fields = [
  { key: "date", label: "วันที่", type: "date" },
  { key: "amount", label: "จำนวน", type: "number" },
  { key: "note", label: "ข้อความ", type: "text" },
  {
    key: "decision",
    label: "ผลติดตาม",
    options: ["รายงาน", "ไม่รายงาน", "007", "42"],
    type: "dropdown",
  },
  { key: "confirmed", label: "ยืนยัน", type: "boolean" },
] as const;

const field = ({ key, label, type, ...rest }: (typeof fields)[number]) => ({
  id: `folio_${key}`,
  key,
  label,
  options: "options" in rest ? rest.options : [],
  required: true,
  type,
});

export const acceptanceBindings = spreadsheetBindingSchema.parse({
  fields: fields.map((definition) => ({
    ...field(definition),
    anchor: `folio_${definition.key}`,
  })),
  table: {
    anchor: "folio_body",
    columns: fields.map((definition, offset) => ({
      ...field(definition),
      id: `folio_row_${definition.key}`,
      offset,
    })),
    id: "folio_table",
    key: "activities",
    label: "กิจกรรม",
  },
  version: 1,
});

export const acceptanceWorkbook = () =>
  mutatePart(
    fixtureWorkbook({
      cells: [
        ...fields.map(({ label }, i) => ({
          address: `A${i + 1}`,
          value: label,
        })),
        ...fields.map(({ label }, i) => ({
          address: `${"ABCDE"[i]}8`,
          value: label,
        })),
        { address: "C5", value: "Adjacent" },
        { address: "C6", value: "Labels TRUE / FALSE stay" },
        { address: "G12", formula: "B2+1", value: 999 },
        {
          address: "H12",
          formula: 'IF(ISLOGICAL(B5),"LOGIC-OK","LOGIC-BROKEN")',
          value: 0,
        },
        { address: "A15", value: "Outside print area" },
      ],
      merges: ["B1:C1"],
      names: {
        ...Object.fromEntries(
          fields.map(({ key }, i) => [
            `folio_${key}`,
            i === 0 ? "'Form'!$B$1:$C$1" : `'Form'!$B$${i + 1}`,
          ])
        ),
        folio_body: "'Form'!$A$9:$E$10",
      },
    }),
    "xl/workbook.xml",
    (xml) =>
      xml.replace(
        "</definedNames>",
        '<definedName name="_xlnm.Print_Area" localSheetId="0">Form!$A$1:$H$12</definedName></definedNames>'
      )
  );

export const acceptanceData = {
  activities: [
    {
      amount: 0,
      confirmed: true,
      date: "08/12/2569",
      decision: "42",
      note: "Synthetic answer",
    },
  ],
  amount: 0,
  confirmed: false,
  date: "08/12/2569",
  decision: "รายงาน",
  note: "Synthetic answer",
};

export const seedAcceptance = async (workbook: Uint8Array) => {
  resolveSpreadsheetContract(
    acceptanceBindings,
    readSpreadsheetWorkbook(workbook)
  );
  const id = crypto.randomUUID();
  const publicId = id.replaceAll("-", "");
  const objectKey = `tests/typed-workflow/${id}/template.xlsx`;
  await putObject(objectKey, workbook, XLSX_CONTENT_TYPE);
  await prisma.form.create({
    data: {
      documentKind: "xlsx",
      id,
      publicId,
      publishedTemplate: {
        create: {
          contentHash: Bun.CryptoHasher.hash("sha256", workbook, "hex"),
          documentKey: `template-${id}`,
          manifest: {
            create: {
              configurationHash: id,
              fields: {
                create: spreadsheetManifestFieldData(acceptanceBindings),
              },
            },
          },
          objectKey,
          version: 1,
        },
      },
      status: "published",
      title: `Synthetic typed workflow ${publicId.slice(0, 8)}`,
      version: 1,
    },
  });
  const account = async (role: "admin" | "user", name: string) => {
    const password = `${crypto.randomUUID()}!aA1`;
    const user = await createCredentialFixture({
      email: `${name.toLowerCase()}-${id}@example.test`,
      name: `Synthetic ${name}`,
      password,
      role,
    });
    return { ...user, password };
  };
  const [admin, owner, outsider] = await Promise.all([
    account("admin", "Admin"),
    account("user", "Owner"),
    account("user", "Outsider"),
  ]);
  return { admin, outsider, owner, publicId };
};
