import { prisma } from "@onlyoffice/db";

import { spreadsheetColumnName } from "../documents/spreadsheets/contract";
import type { SpreadsheetRange } from "../documents/spreadsheets/contract";
import { processSpreadsheet } from "../documents/spreadsheets/engine";
import { resetSpreadsheetPicturePlaceholders } from "../documents/spreadsheets/pictures";
import {
  protectSpreadsheet,
  unprotectSpreadsheet,
} from "../documents/spreadsheets/protection";
import {
  stripSpreadsheetUploadPoc,
  spreadsheetUploadPocTargets,
} from "../documents/spreadsheets/upload-poc";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
  XLSX_CONTENT_TYPE,
} from "../documents/spreadsheets/workbook";
import {
  spreadsheetContractForTemplate,
  spreadsheetBindingsFromFields,
  storedSpreadsheetBindings,
} from "../forms/spreadsheet-fields";
import type { ResponseWithSnapshot } from "../model-types";
import {
  drainObjectCleanupIntents,
  objectCleanupIntentGraceMs,
} from "../operations/object-cleanup";
import { readObject, putObject, objectKey } from "../storage";
import {
  hasSpreadsheetAttachments,
  spreadsheetAttachmentSlots,
} from "./attachment-data";
import {
  rewriteSpreadsheetAttachmentLinks,
  spreadsheetCellLinks,
} from "./attachment-projection";

/** Read-only copies remove only declared attachment controls; editable and legacy artifacts stay intact. */
export const responseSpreadsheetExport = async (
  bytes: Uint8Array,
  publishedTemplateId: string,
  liveDraftObjectKey?: string
): Promise<Uint8Array> => {
  const manifest = await prisma.fieldManifest.findUnique({
    include: {
      fields: { orderBy: { position: "asc" } },
      publishedTemplate: {
        include: { prefillConfiguration: { include: { fields: true } } },
      },
    },
    where: { publishedTemplateId },
  });
  if (!manifest) {
    return bytes;
  }
  const bindings = spreadsheetBindingsFromFields(
    manifest.fields,
    manifest.publishedTemplate.prefillConfiguration?.fields
  );
  if (!hasSpreadsheetAttachments(bindings)) {
    return bytes;
  }
  let exported = bytes;
  if (liveDraftObjectKey) {
    const saved = readSpreadsheetWorkbook(await readObject(liveDraftObjectKey));
    const live = readSpreadsheetWorkbook(bytes);
    const savedContract = resolveSpreadsheetContract(bindings, saved);
    const liveContract = resolveSpreadsheetContract(bindings, live);
    const positions = new Map(
      [...spreadsheetAttachmentSlots(savedContract)].map(({ key, address }) => [
        key,
        address,
      ])
    );
    const slots = [...spreadsheetAttachmentSlots(liveContract)];
    if (
      live.sheet !== saved.sheet ||
      positions.size !== slots.length ||
      slots.some(({ key, address }) => positions.get(key) !== address)
    ) {
      throw new Error(
        "The attachment positions changed in the workbook export"
      );
    }
    const links = spreadsheetCellLinks(saved);
    exported = rewriteSpreadsheetAttachmentLinks(
      bytes,
      live,
      new Map(slots.map(({ address }) => [address, links.get(address) ?? ""]))
    );
  }
  const declared = new Set(
    [...bindings.fields, ...(bindings.table?.columns ?? [])]
      .filter((field) => field.attachment)
      .map((field) => field.id)
  );
  const retained = new Set(
    spreadsheetUploadPocTargets(exported, bindings)
      .filter((target) => !declared.has(target.bindingId))
      .map((target) => target.bindingId)
  );
  return stripSpreadsheetUploadPoc(exported, retained);
};

interface SpreadsheetInitializationDependencies {
  processSpreadsheet?: typeof processSpreadsheet;
  putObject?: typeof putObject;
}

const cleanupInitializationObjects = async (keys: string[]): Promise<void> => {
  try {
    await prisma.objectCleanupIntent.updateMany({
      data: { cleanupAfter: new Date() },
      where: { objectKey: { in: keys } },
    });
    await drainObjectCleanupIntents(keys);
  } catch (error) {
    // A persisted intent lets recovery retry without hiding the initialization outcome.
    console.error("Spreadsheet initialization cleanup will be retried", error);
  }
};

const initializedSpreadsheetDraft = (
  response: ResponseWithSnapshot | null
): response is ResponseWithSnapshot =>
  response !== null &&
  response.status === "draft" &&
  response.draftObjectKey !== null &&
  response.draftDocumentKey !== null &&
  response.spreadsheetInitialized;

export const initializeSpreadsheetResponse = async (
  response: ResponseWithSnapshot,
  dependencies: SpreadsheetInitializationDependencies = {}
): Promise<ResponseWithSnapshot> => {
  if (response.spreadsheetInitialized) {
    return response;
  }
  if (!response.draftObjectKey || !response.draftDocumentKey) {
    throw new Error("Spreadsheet response document is unavailable");
  }
  let sourceBytes: Uint8Array;
  try {
    sourceBytes = await readObject(response.draftObjectKey);
  } catch (error) {
    // A concurrent initializer may already have retired this old source object.
    const current = await prisma.response.findUnique({
      include: { prefillSnapshot: true },
      where: { id: response.id },
    });
    if (initializedSpreadsheetDraft(current)) {
      return current;
    }
    throw error;
  }
  const contract = await spreadsheetContractForTemplate(
    response.publishedTemplateId,
    readSpreadsheetWorkbook(sourceBytes)
  );
  const snapshot = (response.prefillSnapshot?.values ?? {}) as Record<
    string,
    unknown
  >;
  const locks = (response.prefillSnapshot?.lockedFields ?? {}) as Record<
    string,
    unknown
  >;
  const values = contract.fields
    .filter((field) => !field.computed && Object.hasOwn(snapshot, field.key))
    .map((field) => {
      const range = contract.locations[field.anchor] as SpreadsheetRange;
      const value = snapshot[field.key];
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean" &&
        value !== null
      ) {
        throw new Error("Invalid scalar Prefill value");
      }
      return {
        address: `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
        value,
      };
    });
  // Template examples are not saved picker answers. A new Response starts each
  // managed answer empty; resume/resubmission already has an initialized baseline.
  for (const field of contract.fields.filter(
    (candidate) => candidate.source === "pdms-project-name"
  )) {
    const range = contract.locations[field.anchor] as SpreadsheetRange;
    values.push({
      address: `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
      value: null,
    });
  }
  if (contract.table) {
    const body = contract.locations[contract.table.anchor] as SpreadsheetRange;
    for (const column of contract.table.columns.filter(
      (candidate) => candidate.source === "pdms-project-name"
    )) {
      for (let row = body.firstRow; row <= body.lastRow; row += 1) {
        values.push({
          address: `${spreadsheetColumnName(body.firstColumn + column.offset)}${row + 1}`,
          value: null,
        });
      }
    }
  }
  const result = await (dependencies.processSpreadsheet ?? processSpreadsheet)(
    unprotectSpreadsheet(sourceBytes),
    { bindings: storedSpreadsheetBindings(contract), values }
  );
  const workbook = readSpreadsheetWorkbook(result.workbook);
  const state = resolveSpreadsheetContract(
    storedSpreadsheetBindings(contract),
    workbook
  );
  const locked = new Set(
    Object.keys(locks).filter((key) => locks[key] === true)
  );
  const bytes = protectSpreadsheet(
    resetSpreadsheetPicturePlaceholders(result.workbook, state, {
      lockPosition: true,
    }),
    state,
    locked
  );
  const nextObjectKey = objectKey(
    "responses",
    response.id,
    "draft",
    crypto.randomUUID(),
    "xlsx"
  );
  await prisma.objectCleanupIntent.create({
    data: {
      cleanupAfter: new Date(Date.now() + objectCleanupIntentGraceMs),
      objectKey: nextObjectKey,
    },
  });
  try {
    await (dependencies.putObject ?? putObject)(
      nextObjectKey,
      bytes,
      XLSX_CONTENT_TYPE
    );
    const won = await prisma.$transaction(async (tx) => {
      const updated = await tx.response.updateMany({
        data: {
          draftObjectKey: nextObjectKey,
          spreadsheetInitialized: true,
        },
        where: {
          draftDocumentKey: response.draftDocumentKey,
          draftObjectKey: response.draftObjectKey,
          id: response.id,
          spreadsheetInitialized: false,
          status: "draft",
        },
      });
      if (updated.count !== 1) {
        return false;
      }
      await tx.objectCleanupIntent.delete({
        where: { objectKey: nextObjectKey },
      });
      await tx.objectCleanupIntent.upsert({
        create: { objectKey: response.draftObjectKey as string },
        update: { cleanupAfter: new Date() },
        where: { objectKey: response.draftObjectKey as string },
      });
      return true;
    });
    if (!won) {
      await cleanupInitializationObjects([nextObjectKey]);
      const current = await prisma.response.findUnique({
        include: { prefillSnapshot: true },
        where: { id: response.id },
      });
      if (!initializedSpreadsheetDraft(current)) {
        throw new Error("The response changed while preparing Excel");
      }
      return current;
    }
    await cleanupInitializationObjects([response.draftObjectKey]);
    return {
      ...response,
      draftObjectKey: nextObjectKey,
      spreadsheetInitialized: true,
    };
  } catch (error) {
    await cleanupInitializationObjects([nextObjectKey]);
    throw error;
  }
};
