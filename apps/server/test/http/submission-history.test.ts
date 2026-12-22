// oxlint-disable no-await-in-loop complexity unicorn/no-await-expression-member -- Each case checks one ordered history across API, storage and transaction boundaries.
import { expect, test } from "bun:test";

import { prisma } from "@onlyoffice/db";
import { strToU8, unzipSync, zipSync } from "fflate";
import { z } from "zod";

import { createApp } from "../../src/app";
import { blankSpreadsheet } from "../../src/documents/spreadsheets/blank";
import { spreadsheetManifestFieldData } from "../../src/forms/spreadsheet-fields";
import {
  createOnlyOfficeAuthorization,
  pluginGuid,
} from "../../src/onlyoffice";
import { operationMetadata } from "../../src/operations/model";
import {
  completeCorrectionOperation,
  completeDraftOperation,
} from "../../src/operations/response-completion";
import { initializeSpreadsheetResponse } from "../../src/responses/spreadsheet-document";
import { objectExists, putObject, readObject } from "../../src/storage";
import {
  contentControl,
  contentControlDocument,
  docxXmlFixture,
} from "../fixtures/documents";
import {
  bearerFor,
  createCredentialFixture,
  jsonHeaders,
} from "../fixtures/http";
import type { EditorConfigBody } from "../fixtures/http";

if (!process.env.DATABASE_URL) {
  throw new Error(
    "History HTTP tests require an isolated PostgreSQL DATABASE_URL"
  );
}

const forceSaveWaiters = new Map<string, () => void>();
const app = createApp({
  legacySso: null,
  onlyOffice: {
    convertDocxToPdf: () =>
      Promise.resolve(new TextEncoder().encode("%PDF-test")),
    // Hold the save at its callback boundary so stale-submission races are deterministic.
    forceSave: (documentKey) => {
      forceSaveWaiters.get(documentKey)?.();
      return Promise.resolve(true);
    },
  },
});
const bindings = {
  fields: [
    {
      anchor: "folio_name",
      computed: false,
      id: "folio_name",
      key: "name",
      label: "Name",
      options: [],
      placeholder: null,
      prefillPointer: null,
      prefillPolicy: "editable" as const,
      required: false,
      type: "text" as const,
    },
  ],
  table: null,
  version: 1 as const,
};
const documentFixture = (kind: "docx" | "xlsx", value: string) => {
  if (kind === "docx") {
    return docxXmlFixture({
      document: contentControlDocument(
        contentControl({
          alias: "Name",
          tag: "name",
          type: "<w:text/>",
        }).replace("fixture", value)
      ),
    });
  }
  const archive = unzipSync(blankSpreadsheet());
  archive["xl/workbook.xml"] = strToU8(
    new TextDecoder()
      .decode(archive["xl/workbook.xml"])
      .replace(
        "</workbook>",
        '<definedNames><definedName name="folio_name">Form!$A$1</definedName></definedNames></workbook>'
      )
  );
  archive["xl/worksheets/sheet1.xml"] = strToU8(
    new TextDecoder()
      .decode(archive["xl/worksheets/sheet1.xml"])
      .replace(
        "<sheetData/>",
        `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData>`
      )
  );
  return zipSync(archive);
};

for (const kind of ["docx", "xlsx"] as const) {
  test(`${kind}: a second submission never inherits the first submission's corrections`, async () => {
    const password = "History-regression-password!";
    const admin = await createCredentialFixture({
      email: `history-${crypto.randomUUID()}@example.test`,
      name: "History Admin",
      password,
      role: "admin",
    });
    const bearer = await bearerFor(app, admin.email, password);
    const headers = { Authorization: `Bearer ${bearer}` };
    const get = (path: string) =>
      app.handle(new Request(`http://test.local${path}`, { headers }));
    const publicId = crypto.randomUUID().replaceAll("-", "");
    const formId = crypto.randomUUID();
    const artifact = async (value: string) => {
      const key = `tests/history/${formId}/${crypto.randomUUID()}/${kind}`;
      await putObject(key, documentFixture(kind, value));
      return key;
    };
    const form = await prisma.form.create({
      data: {
        documentKind: kind,
        id: formId,
        publicId,
        publishedTemplate: {
          create: {
            contentHash: "fixture",
            documentKey: crypto.randomUUID(),
            manifest: {
              create: {
                configurationHash: "fixture",
                fields: {
                  create:
                    kind === "xlsx"
                      ? spreadsheetManifestFieldData(bindings)
                      : [
                          {
                            label: "Name",
                            position: 0,
                            tag: "name",
                            type: "text",
                          },
                        ],
                },
              },
            },
            objectKey: await artifact("template"),
            version: 1,
          },
        },
        status: "published",
        title: `History ${kind}`,
        version: 1,
      },
      include: { publishedTemplate: true },
    });
    const response = await prisma.response.create({
      data: {
        formId,
        publishedTemplateId: form.publishedTemplate?.id as string,
        publishedVersion: 1,
        status: "submitted",
        userId: admin.id,
      },
    });
    await prisma.prefillSnapshot.create({
      data: {
        formId,
        lockedFields: {},
        responseId: response.id,
        userId: admin.id,
        values: {},
      },
    });
    const createSubmission = async (value: string, date: string) =>
      prisma.submission.create({
        data: {
          createdAt: new Date(date),
          data: { name: value },
          documentKey: crypto.randomUUID(),
          formId,
          objectKey: await artifact(value),
          responseId: response.id,
          userId: admin.id,
        },
      });
    const first = await createSubmission("first", "2026-01-01T00:00:00Z");
    const firstBytes = await readObject(first.objectKey);
    const firstCorrection = await prisma.correction.create({
      data: {
        actorId: admin.id,
        changedData: { name: "corrected first" },
        data: { name: "corrected first" },
        documentKey: crypto.randomUUID(),
        objectKey: await artifact("corrected first"),
        reason: "First correction",
        responseId: response.id,
        revision: 1,
        submissionId: first.id,
      },
    });
    const base = `/api/admin/results/${response.id}`;
    // Open a workspace for the first submission, then resubmit while it is open.
    const oldEditorResponse = await get(`${base}/correction/editor-config`);
    expect(oldEditorResponse.status).toBe(200);
    const oldEditor = (await oldEditorResponse.json()) as EditorConfigBody;
    const second = await createSubmission("second", "2026-01-02T00:00:00Z");
    expect(await (await get(base)).json()).toMatchObject({
      result: {
        data: { name: "second" },
        document: { state: "submission" },
        latestCorrectionNumber: null,
        revision: 0,
        submissionId: second.id,
      },
    });
    const viewerSchema = z.object({
      config: z.object({
        document: z.object({ key: z.string(), url: z.string() }),
      }),
    });
    const readViewer = async () => {
      const result = await get(`${base}/viewer-config`);
      expect(result.status).toBe(200);
      return viewerSchema.parse(await result.json());
    };
    const viewer = await readViewer();
    const reopenedViewer = await readViewer();
    if (kind === "xlsx") {
      expect(viewer.config.document.key).not.toBe(second.documentKey);
      expect(viewer.config.document.key).not.toBe(
        oldEditor.config.document.key
      );
      expect(reopenedViewer.config.document.key).not.toBe(
        viewer.config.document.key
      );
    } else {
      expect(viewer.config.document.key).toBe(second.documentKey);
      expect(reopenedViewer.config.document.key).toBe(second.documentKey);
    }
    expect(new URL(viewer.config.document.url).pathname).toBe(
      `/onlyoffice/document/${second.documentKey}`
    );
    const selectedDocument = await app.handle(
      new Request(viewer.config.document.url, {
        headers: {
          Authorization: createOnlyOfficeAuthorization({
            url: viewer.config.document.url,
          }),
        },
      })
    );
    expect(selectedDocument.status).toBe(200);
    const selectedBytes: Uint8Array = await readObject(second.objectKey);
    const downloadedBytes: Uint8Array = new Uint8Array(
      await selectedDocument.arrayBuffer()
    );
    expect(downloadedBytes).toEqual(selectedBytes);
    expect((await get(`${base}?revision=1`)).status).toBe(404);
    expect((await get(`${base}/viewer-config?revision=1`)).status).toBe(404);
    expect(
      await (await get(`/api/responses/${response.id}/corrections`)).json()
    ).toMatchObject({
      latestRevision: 0,
      revisions: [{ data: { name: "second" }, revision: 0 }],
    });
    const list = (await (
      await get(`/api/admin/results?form=${publicId}&correction=0`)
    ).json()) as {
      results: { id: string; latestCorrectionNumber: number | null }[];
    };
    expect(list.results).toEqual([
      expect.objectContaining({
        id: response.id,
        latestCorrectionNumber: null,
      }),
    ]);
    expect(
      await (
        await get(`/api/admin/results?form=${publicId}&correction=1`)
      ).json()
    ).toMatchObject({ results: [] });
    const mine = (await (await get("/api/responses/me")).json()) as {
      responses: { id: string; latestCorrectionNumber: number | null }[];
    };
    expect(
      mine.responses.find((row) => row.id === response.id)
        ?.latestCorrectionNumber
    ).toBeNull();
    const save = (editor: EditorConfigBody, selectedSubmissionId?: string) =>
      app.handle(
        new Request(
          `http://test.local${base}/correction${selectedSubmissionId ? `?submissionId=${selectedSubmissionId}` : ""}`,
          {
            body: JSON.stringify({
              data: { name: "corrected second" },
              documentKey: editor.bridge.documentKey,
              reason: "Second correction",
            }),
            headers: {
              ...headers,
              ...jsonHeaders,
              "X-Editor-Capability": editor.bridge.capabilities[
                "save-correction"
              ] as string,
            },
            method: "POST",
          }
        )
      );
    expect((await save(oldEditor)).status).toBe(409);
    const editorResponse = await get(`${base}/correction/editor-config`);
    expect(editorResponse.status).toBe(200);
    const editor = (await editorResponse.json()) as EditorConfigBody;
    const lease = await prisma.editorLease.findUniqueOrThrow({
      where: { id: editor.bridge.lease.id },
    });
    expect(lease.workspaceBaseDocumentKey).toBe(second.documentKey);
    expect(lease.workspaceBaseRevision).toBe(0);
    expect(await readObject(lease.workspaceObjectKey as string)).toEqual(
      await readObject(second.objectKey)
    );
    const forceSaveReady = Promise.withResolvers<boolean>();
    forceSaveWaiters.set(editor.config.document.key, () => {
      forceSaveReady.resolve(true);
    });
    const saveResponse = await save(editor);
    expect({
      error:
        saveResponse.status === 202 ? null : await saveResponse.clone().json(),
      status: saveResponse.status,
    }).toEqual({ error: null, status: 202 });
    const { operationId } = (await saveResponse.json()) as {
      operationId: string;
    };
    // The force-save worker commits pending -> processing before calling the client.
    await forceSaveReady.promise;
    forceSaveWaiters.delete(editor.config.document.key);
    const operation = await prisma.operation.findUniqueOrThrow({
      where: { id: operationId },
    });
    const metadata = operationMetadata(operation.metadata);
    expect(metadata).toMatchObject({
      baseDocumentKey: second.documentKey,
      baseRevision: 0,
      submissionId: second.id,
    });
    // Completion consumes the validated document/data emitted by the document pipeline.
    const correctedBytes = documentFixture(kind, "corrected second");
    const correctedMetadata = {
      ...metadata,
      data: { name: "corrected second" },
    };
    await putObject(metadata.finalObjectKey, correctedBytes);
    await completeCorrectionOperation(
      operation,
      correctedMetadata,
      correctedBytes
    );
    const corrected = await prisma.correction.findFirstOrThrow({
      where: { submissionId: second.id },
    });
    // Keep existing response-wide revision URLs unique.
    expect(corrected.revision).toBe(2);
    expect(corrected.changedData).toEqual({
      name: "corrected second",
    });
    expect(await (await get(base)).json()).toMatchObject({
      result: {
        data: { name: "corrected second" },
        revision: 2,
        submissionId: second.id,
      },
    });
    expect(
      await (
        await get(`/api/admin/results?form=${publicId}&correction=2`)
      ).json()
    ).toMatchObject({
      results: [
        expect.objectContaining({ id: response.id, latestCorrectionNumber: 2 }),
      ],
    });
    expect(
      await (await get(`/api/submissions/${first.id}/data`)).json()
    ).toMatchObject({ data: { name: "corrected first" }, revision: 1 });
    expect(
      await (
        await get(`/api/submissions/${first.id}/data?revision=original`)
      ).json()
    ).toMatchObject({ data: { name: "first" }, revision: 0 });
    expect(
      (await get(`/api/submissions/${first.id}/data?revision=2`)).status
    ).toBe(404);
    expect(
      await prisma.correction.findUnique({ where: { id: firstCorrection.id } })
    ).toEqual(firstCorrection);
    expect(await readObject(first.objectKey)).toEqual(firstBytes);
    const download = await get(`/api/submissions/${second.id}/${kind}`);
    expect(download.status).toBe(200);
    expect([...new Uint8Array(await download.arrayBuffer())]).toEqual([
      ...correctedBytes,
    ]);

    // A correction opened against the second submission still targets that
    // exact submission even after a newer (third) submission supersedes it —
    // editing a specific historical submission must not silently flip onto
    // whichever submission is now latest for the response.
    const nextEditor = (await (
      await get(`${base}/correction/editor-config`)
    ).json()) as EditorConfigBody;
    const nextSave = await save(nextEditor);
    expect(nextSave.status).toBe(202);
    const pendingId = ((await nextSave.json()) as { operationId: string })
      .operationId;
    const pending = await prisma.operation.findUniqueOrThrow({
      where: { id: pendingId },
    });
    const third = await createSubmission("third", "2026-01-03T00:00:00Z");
    const pendingMetadata = operationMetadata(pending.metadata);
    expect(pendingMetadata.submissionId).toBe(second.id);
    const thirdCorrectedBytes = documentFixture(kind, "corrected again");
    await putObject(pendingMetadata.finalObjectKey, thirdCorrectedBytes);
    await completeCorrectionOperation(
      pending,
      { ...pendingMetadata, data: { name: "corrected again" } },
      thirdCorrectedBytes
    );
    expect(
      await prisma.correction.count({ where: { responseId: response.id } })
    ).toBe(3);
    expect(
      await prisma.correction.findFirst({
        orderBy: { revision: "desc" },
        where: { responseId: response.id },
      })
    ).toMatchObject({
      data: { name: "corrected again" },
      submissionId: second.id,
    });
    expect(await (await get(base)).json()).toMatchObject({
      result: { data: { name: "third" }, revision: 0, submissionId: third.id },
    });

    const ownerDraft = await prisma.response.update({
      data: {
        draftData: { name: "in progress" },
        draftDocumentKey: crypto.randomUUID(),
        draftObjectKey: await artifact("in progress"),
        status: "draft",
      },
      where: { id: response.id },
    });
    const historicalConfig = await get(
      `${base}/correction/editor-config?submissionId=${first.id}`
    );
    expect(historicalConfig.status).toBe(200);
    const historicalEditor =
      (await historicalConfig.json()) as EditorConfigBody;
    const historicalReady = Promise.withResolvers<boolean>();
    forceSaveWaiters.set(historicalEditor.config.document.key, () => {
      historicalReady.resolve(true);
    });
    const historicalSave = await save(historicalEditor, first.id);
    expect(historicalSave.status).toBe(202);
    const { operationId: historicalId } = (await historicalSave.json()) as {
      operationId: string;
    };
    await historicalReady.promise;
    forceSaveWaiters.delete(historicalEditor.config.document.key);
    const historicalOperation = await prisma.operation.findUniqueOrThrow({
      where: { id: historicalId },
    });
    const historicalMetadata = operationMetadata(historicalOperation.metadata);
    expect(historicalMetadata).toMatchObject({
      baseDocumentKey: firstCorrection.documentKey,
      submissionId: first.id,
    });
    const historicalBytes = documentFixture(kind, "historical correction");
    await putObject(historicalMetadata.finalObjectKey, historicalBytes);
    await completeCorrectionOperation(
      historicalOperation,
      { ...historicalMetadata, data: { name: "historical correction" } },
      historicalBytes
    );
    expect(
      await (await get(`/api/submissions/${first.id}/data`)).json()
    ).toMatchObject({
      data: { name: "historical correction" },
      revision: 4,
    });
    expect(
      await (await get(`/api/submissions/${third.id}/data`)).json()
    ).toMatchObject({
      data: { name: "third" },
      revision: 0,
    });
    expect(
      await prisma.response.findUnique({
        where: { id: response.id },
      })
    ).toMatchObject({
      draftData: ownerDraft.draftData,
      draftDocumentKey: ownerDraft.draftDocumentKey,
      draftObjectKey: ownerDraft.draftObjectKey,
      status: "draft",
    });
    // Filter by the current submission before taking a page, including revision 0.
    // Put more than one batch of nonmatches before the 26 uncorrected results.
    const pageUsers = Array.from({ length: 56 }, (_, index) => ({
      email: `page-${formId}-${index}@example.test`,
      emailVerified: true,
      enabled: true,
      id: crypto.randomUUID(),
      name: "History page user",
    }));
    await prisma.user.createMany({ data: pageUsers });
    const pageResponses = pageUsers.map((user, index) => ({
      formId,
      id: crypto.randomUUID(),
      publishedTemplateId: response.publishedTemplateId,
      publishedVersion: 1,
      status: "submitted" as const,
      updatedAt: new Date(
        index < 26 ? "2026-03-01T00:00:00Z" : "2026-03-02T00:00:00Z"
      ),
      userId: user.id,
    }));
    await prisma.response.createMany({ data: pageResponses });
    const pageSubmissions = pageResponses.flatMap((row) =>
      [0, 1].map((index) => ({
        createdAt: new Date(`2026-02-0${index + 1}T00:00:00Z`),
        data: { name: `page ${index}` },
        documentKey: crypto.randomUUID(),
        formId,
        id: crypto.randomUUID(),
        objectKey: first.objectKey,
        responseId: row.id,
        userId: row.userId,
      }))
    );
    await prisma.submission.createMany({ data: pageSubmissions });
    await prisma.correction.createMany({
      data: pageSubmissions
        .filter((_, index) => index % 2 === 0)
        .map((sub) => ({
          actorId: admin.id,
          changedData: {},
          data: { name: "old correction" },
          documentKey: crypto.randomUUID(),
          objectKey: firstCorrection.objectKey,
          reason: "Previous submission only",
          responseId: sub.responseId,
          revision: 1,
          submissionId: sub.id,
        })),
    });
    await prisma.correction.createMany({
      data: pageSubmissions
        .filter((_, index) => index >= 52 && index % 2 === 1)
        .map((sub) => ({
          actorId: admin.id,
          changedData: {},
          data: { name: "current correction" },
          documentKey: crypto.randomUUID(),
          objectKey: firstCorrection.objectKey,
          reason: "Current submission",
          responseId: sub.responseId,
          revision: 2,
          submissionId: sub.id,
        })),
    });
    const filter = `/api/admin/results?form=${publicId}&user=PAGE-${formId}&state=submitted&from=2026-02-01&to=2026-04-01&correction=0`;
    const pageOne = (await (await get(filter)).json()) as {
      pagination: {
        page: number;
        pageSize: number;
        total: number;
        totalPages: number;
      };
      results: { id: string; latestCorrectionNumber: number | null }[];
    };
    expect(pageOne.results).toHaveLength(25);
    expect(
      pageOne.results.every((row) => row.latestCorrectionNumber === null)
    ).toBe(true);
    expect(pageOne.pagination).toEqual({
      page: 1,
      pageSize: 25,
      total: 26,
      totalPages: 2,
    });
    const pageTwo = (await (await get(`${filter}&page=2`)).json()) as {
      pagination: { page: number; total: number; totalPages: number };
      results: { id: string }[];
    };
    expect(pageTwo.results).toHaveLength(1);
    expect(pageTwo.pagination).toMatchObject({
      page: 2,
      total: 26,
      totalPages: 2,
    });
    expect(
      new Set([...pageOne.results, ...pageTwo.results].map((row) => row.id))
        .size
    ).toBe(26);
    // Revision 1 exists on every response, but only on older submissions.
    expect(
      await (await get(filter.replace("correction=0", "correction=1"))).json()
    ).toMatchObject({
      pagination: { page: 1, total: 0, totalPages: 1 },
      results: [],
    });
    const correctedFilter = filter.replace("correction=0", "correction=2");
    const correctedPageOne = (await (await get(correctedFilter)).json()) as {
      pagination: {
        page: number;
        pageSize: number;
        total: number;
        totalPages: number;
      };
      results: { id: string; latestCorrectionNumber: number | null }[];
    };
    expect(correctedPageOne.results).toHaveLength(25);
    expect(
      correctedPageOne.results.every((row) => row.latestCorrectionNumber === 2)
    ).toBe(true);
    expect(correctedPageOne.pagination).toEqual({
      page: 1,
      pageSize: 25,
      total: 30,
      totalPages: 2,
    });
    const correctedPageTwo = (await (
      await get(`${correctedFilter}&page=2`)
    ).json()) as {
      pagination: { page: number; total: number; totalPages: number };
      results: { id: string; latestCorrectionNumber: number | null }[];
    };
    expect(correctedPageTwo.results).toHaveLength(5);
    expect(correctedPageTwo.pagination).toMatchObject({
      page: 2,
      total: 30,
      totalPages: 2,
    });
    expect(
      correctedPageTwo.results.every((row) => row.latestCorrectionNumber === 2)
    ).toBe(true);
    expect(
      new Set(
        [...correctedPageOne.results, ...correctedPageTwo.results].map(
          (row) => row.id
        )
      ).size
    ).toBe(30);
  });
}

const roundDocument = (kind: "docx" | "xlsx", name: string, note: string) => {
  if (kind === "docx") {
    return docxXmlFixture({
      document: contentControlDocument(
        [
          ["name", name],
          ["note", note],
        ]
          .map(([tag, value]) =>
            contentControl({
              alias: tag as string,
              tag: tag as string,
              type: "<w:text/>",
            }).replace("fixture", value as string)
          )
          .join("")
      ),
    });
  }
  const archive = unzipSync(blankSpreadsheet());
  const replace = (path: string, from: string, to: string) => {
    archive[path] = strToU8(
      new TextDecoder().decode(archive[path]).replace(from, to)
    );
  };
  replace(
    "xl/workbook.xml",
    "</workbook>",
    '<definedNames><definedName name="folio_name">Form!$A$1</definedName><definedName name="folio_note">Form!$A$2</definedName></definedNames></workbook>'
  );
  replace(
    "xl/worksheets/sheet1.xml",
    "<sheetData/>",
    `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${name}</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>${note}</t></is></c></row></sheetData>`
  );
  return zipSync(archive);
};

const prefilledRound = async (kind: "docx" | "xlsx") => {
  const password = "Prefill-round-password!";
  const user = await createCredentialFixture({
    email: `prefill-round-${crypto.randomUUID()}@example.test`,
    name: "Prefill round User",
    password,
  });
  const headers = {
    Authorization: `Bearer ${await bearerFor(app, user.email, password)}`,
  };
  const publicId = crypto.randomUUID().replaceAll("-", "");
  const formId = crypto.randomUUID();
  const artifact = async (name: string, note: string) => {
    const key = `tests/prefill-round/${formId}/${crypto.randomUUID()}/${kind}`;
    await putObject(key, roundDocument(kind, name, note));
    return key;
  };
  const [nameField] = bindings.fields;
  if (!nameField) {
    throw new Error("The name binding fixture is missing");
  }
  const templateKey = await artifact("template name", "template note");
  const form = await prisma.form.create({
    data: {
      documentKind: kind,
      id: formId,
      publicId,
      publishedTemplate: {
        create: {
          contentHash: "fixture",
          documentKey: crypto.randomUUID(),
          manifest: {
            create: {
              configurationHash: "fixture",
              fields: {
                create:
                  kind === "xlsx"
                    ? spreadsheetManifestFieldData({
                        ...bindings,
                        fields: [
                          nameField,
                          {
                            ...nameField,
                            anchor: "folio_note",
                            id: "folio_note",
                            key: "note",
                            label: "Note",
                          },
                        ],
                      })
                    : ["name", "note"].map((tag, position) => ({
                        label: tag,
                        position,
                        tag,
                        type: "text" as const,
                      })),
              },
            },
          },
          objectKey: templateKey,
          version: 1,
        },
      },
      status: "published",
      title: `Prefill round ${kind}`,
      version: 1,
    },
    include: { publishedTemplate: true },
  });
  const response = await prisma.response.create({
    data: {
      formId,
      publishedTemplateId: form.publishedTemplate?.id as string,
      publishedVersion: 1,
      status: "submitted",
      userId: user.id,
    },
  });
  const values = { name: "Chiang Mai" };
  const lockedFields = { name: true };
  const firstSnapshot = await prisma.prefillSnapshot.create({
    data: {
      formId,
      lockedFields,
      responseId: response.id,
      userId: user.id,
      values,
    },
  });
  const submittedKey = await artifact("Chiang Mai", "User answer");
  const submission = await prisma.submission.create({
    data: {
      data: { name: "Chiang Mai", note: "User answer" },
      documentKey: crypto.randomUUID(),
      formId,
      objectKey: submittedKey,
      responseId: response.id,
      userId: user.id,
    },
  });
  const startRequest = (body: Record<string, unknown>) =>
    app.handle(
      new Request(`http://test.local/api/forms/${publicId}/start`, {
        body: JSON.stringify(body),
        headers: { ...headers, ...jsonHeaders },
        method: "POST",
      })
    );
  return {
    artifact,
    firstSnapshot,
    formId,
    headers,
    lockedFields,
    publicId,
    response,
    startRequest,
    submission,
    templateKey,
    user,
    values,
  };
};

for (const kind of ["docx", "xlsx"] as const) {
  test(`${kind}: a new round keeps the prefilled values and locks but clears User answers`, async () => {
    const {
      firstSnapshot,
      headers,
      lockedFields,
      response,
      startRequest,
      submission,
      templateKey,
      values,
    } = await prefilledRound(kind);

    const start = await startRequest({ newRound: true });
    expect(start.status).toBe(200);
    const started = (await start.json()) as {
      editorConfigUrl: string;
      prefill: unknown;
    };
    const prefill = { data: values, editableFields: { name: false } };
    expect(started.prefill).toEqual(prefill);

    const snapshot = await prisma.prefillSnapshot.findUniqueOrThrow({
      where: { responseId: response.id },
    });
    expect(snapshot).toMatchObject({ lockedFields, values });
    // Correction and ECM checks recognise a round by its snapshot id.
    expect(snapshot.id).not.toBe(firstSnapshot.id);

    const draft = await prisma.response.findUniqueOrThrow({
      include: { prefillSnapshot: true },
      where: { id: response.id },
    });
    expect(draft.draftData).toBeNull();
    expect(await readObject(draft.draftObjectKey as string)).toEqual(
      await readObject(templateKey)
    );
    if (kind === "xlsx") {
      // Capture what the first opening writes into the untouched template.
      const written: unknown[] = [];
      const initialized = await initializeSpreadsheetResponse(draft, {
        processSpreadsheet: (workbook, options) => {
          written.push(...(options?.values ?? []));
          return Promise.resolve({ workbook });
        },
      });
      expect(written).toEqual([{ address: "A1", value: "Chiang Mai" }]);
      expect(initialized.spreadsheetInitialized).toBe(true);
    } else {
      const opened = await app.handle(
        new Request(`http://test.local${started.editorConfigUrl}`, { headers })
      );
      expect(opened.status).toBe(200);
      const { config } = (await opened.json()) as {
        config: {
          editorConfig: {
            plugins: { options: Record<string, { prefill?: unknown }> };
          };
        };
      };
      expect(config.editorConfig.plugins.options[pluginGuid]?.prefill).toEqual(
        prefill
      );

      // The page reopens the same URL after saving an edited, editable value.
      await prisma.prefillSnapshot.update({
        data: { lockedFields: { name: false } },
        where: { responseId: response.id },
      });
      await prisma.response.update({
        data: { draftData: { name: "Edited by User" } },
        where: { id: response.id },
      });
      const reopened = await app.handle(
        new Request(`http://test.local${started.editorConfigUrl}`, { headers })
      );
      expect(reopened.status).toBe(200);
      const saved = (await reopened.json()) as { config: typeof config };
      expect(
        saved.config.editorConfig.plugins.options[pluginGuid]?.prefill
      ).toBeUndefined();
    }
    expect(
      await prisma.submission.findUniqueOrThrow({
        where: { id: submission.id },
      })
    ).toEqual(submission);
  });
}

for (const kind of ["docx", "xlsx"] as const) {
  test(`${kind}: clearing an unsent Draft keeps prefill and history but drops its answers and late saves`, async () => {
    const {
      artifact,
      firstSnapshot,
      formId,
      lockedFields,
      publicId,
      response,
      startRequest,
      submission,
      templateKey,
      user,
      values,
    } = await prefilledRound(kind);
    const readResponse = () =>
      prisma.response.findUniqueOrThrow({ where: { id: response.id } });
    const submittedState = await readResponse();

    // A page left open on the Draft after it was submitted elsewhere.
    const stale = await startRequest({ resetDraft: true });
    expect(await stale.json()).toMatchObject({ submissionId: submission.id });
    expect(await readResponse()).toEqual(submittedState);

    const draftDocumentKey = crypto.randomUUID();
    const draftObjectKey = `responses/${response.id}/draft/${crypto.randomUUID()}/${kind}`;
    await putObject(
      draftObjectKey,
      roundDocument(kind, "Chiang Mai", "Unsent answer")
    );
    const draft = await prisma.response.update({
      data: {
        draftData: { name: "Chiang Mai", note: "Unsent answer" },
        draftDocumentKey,
        draftObjectKey,
        spreadsheetInitialized: true,
        status: "draft",
      },
      where: { id: response.id },
    });
    const session = await prisma.session.findFirstOrThrow({
      where: { userId: user.id },
    });
    await prisma.editorLease.create({
      data: {
        capabilityDigest: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        holderSessionId: session.id,
        holderUserId: user.id,
        targetId: response.id,
        targetType: "response",
      },
    });

    // The next-round request comes from a submitted page and must never erase.
    expect((await startRequest({ newRound: true })).status).toBe(200);
    expect(await readResponse()).toEqual(draft);

    const saveMetadata = {
      action: "save-draft",
      data: { note: "Unsent answer" },
      documentKind: kind,
      finalObjectKey: await artifact("Chiang Mai", "Unsent answer"),
      formId,
      publicId,
      responseId: response.id,
      stagedObjectKey: await artifact("Chiang Mai", "Unsent answer"),
    };
    const save = await prisma.operation.create({
      data: {
        actorId: user.id,
        documentKey: draftDocumentKey,
        formId,
        metadata: saveMetadata,
        ownerUserId: user.id,
        responseId: response.id,
        status: "processing",
        targetId: response.id,
        targetType: "response",
        type: "save_draft",
      },
    });
    const duringSave = await startRequest({ resetDraft: true });
    expect(duringSave.status).toBe(409);
    expect(await duringSave.json()).toMatchObject({
      error: "operation_in_progress",
    });
    expect(await readResponse()).toEqual(draft);
    await prisma.operation.update({
      data: { status: "completed" },
      where: { id: save.id },
    });

    // One file belongs to the Draft alone; the Submission also uses the other.
    const attach = async (tag: string, snapshotIds: string[]) => {
      const version = await prisma.ecmAttachmentVersion.create({
        data: {
          accountKey: "fixture",
          bindingId: tag,
          category: "fixture",
          documentNumber: "1",
          filename: `${tag}-${response.id}`,
          id: crypto.randomUUID(),
          operationId: save.id,
          originalName: `${tag}.pdf`,
          requestSettledAt: new Date(),
          responseId: response.id,
          sizeBytes: 1,
          state: "committed",
          tag,
        },
      });
      await prisma.ecmAttachmentReference.createMany({
        data: snapshotIds.map((snapshotId) => ({
          responseId: response.id,
          snapshotId,
          versionId: version.id,
        })),
      });
      return version.id;
    };
    const draftOnly = await attach("draft_only", [draftDocumentKey]);
    const shared = await attach("shared", [
      draftDocumentKey,
      submission.documentKey,
    ]);

    const reset = await startRequest({ resetDraft: true });
    expect({ body: await reset.json(), status: reset.status }).toMatchObject({
      body: {
        prefill: { data: values, editableFields: { name: false } },
        response: { id: response.id },
      },
      status: 200,
    });
    const cleared = await readResponse();
    expect(cleared).toMatchObject({
      draftData: null,
      spreadsheetInitialized: false,
      status: "draft",
    });
    expect(cleared.draftDocumentKey).not.toBe(draftDocumentKey);
    expect(await readObject(cleared.draftObjectKey as string)).toEqual(
      await readObject(templateKey)
    );
    expect(await objectExists(draftObjectKey)).toBe(false);
    const snapshot = await prisma.prefillSnapshot.findUniqueOrThrow({
      where: { responseId: response.id },
    });
    expect(snapshot).toMatchObject({ lockedFields, values });
    expect(snapshot.id).not.toBe(firstSnapshot.id);
    expect(
      await prisma.editorLease.count({ where: { targetId: response.id } })
    ).toBe(0);

    // A save captured before the clear cannot bring the old answers back.
    const lateBytes = roundDocument(kind, "Chiang Mai", "Unsent answer");
    await expect(
      completeDraftOperation(save, operationMetadata(saveMetadata), lateBytes)
    ).rejects.toMatchObject({ code: "stale_operation" });
    expect(await readResponse()).toEqual(cleared);

    expect(
      await prisma.ecmAttachmentReference.findMany({
        select: { snapshotId: true, versionId: true },
        where: { responseId: response.id },
      })
    ).toEqual([{ snapshotId: submission.documentKey, versionId: shared }]);
    expect(
      await prisma.ecmAttachmentCleanup.findMany({
        select: { versionId: true },
        where: { responseId: response.id },
      })
    ).toEqual([{ versionId: draftOnly }]);
    expect(
      await prisma.submission.findUniqueOrThrow({
        where: { id: submission.id },
      })
    ).toEqual(submission);
    expect(await objectExists(submission.objectKey)).toBe(true);
    expect(
      await prisma.auditEvent.count({
        where: { action: "reset_draft", targetId: response.id },
      })
    ).toBe(1);
  });
}
