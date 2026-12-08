import { expect, test } from "bun:test";
import { setImmediate as flushCommands } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { createOffice } from "../src/office.js";

test("native workbook capture works when Folio plugin and editor have different origins without losing active cell edits", async () => {
  const previous = globalThis.window;
  let editing = true;
  const nativeEditor = {
    asc_closeCellEditor: () => {
      editing = false;
      return true;
    },
    asc_getCellEditMode: () => editing,
  };
  const nativeApi = {
    GetActiveSheet: () => ({ worksheet: { workbook: { oApi: nativeEditor } } }),
  };
  globalThis.window = {
    Asc: {
      plugin: {
        callCommand(command, _close, _recalculate, done) {
          done(
            runInNewContext(`(${command.toString()})()`, {
              Api: nativeApi,
              Asc: { scope: {} },
            })
          );
        },
        executeMethod(method, args, done) {
          if (method !== "GetFileToDownload" || args[0] !== "xlsx" || editing) {
            throw new Error("Native snapshot must include confirmed cell edit");
          }
          done("https://office.example.test/cache/snapshot.xlsx");
        },
      },
    },
    clearTimeout,
    get parent() {
      throw new DOMException("Blocked cross-origin frame", "SecurityError");
    },
    setTimeout,
  };
  try {
    expect(await createOffice({ documentKind: "xlsx" }).captureWorkbook()).toBe(
      "https://office.example.test/cache/snapshot.xlsx"
    );
    expect(editing).toBe(false);
  } finally {
    globalThis.window = previous;
  }
});

test("picture work waits for an in-flight workbook capture in the same native plugin", async () => {
  const previous = globalThis.window;
  const pending = new Map();
  const commands = [];
  globalThis.window = {
    Asc: {
      plugin: {
        callCommand(_command, _close, _recalculate, done) {
          commands.push(window.Asc.scope?.picture);
          pending.set("command", done);
        },
        executeMethod(_method, _args, done) {
          pending.set("snapshot", done);
        },
      },
      scope: {},
    },
    clearTimeout,
    setTimeout,
  };
  try {
    const capture = createOffice({}).captureWorkbook();
    await flushCommands();
    const confirmCell = pending.get("command");
    window.Asc.scope.picture = "replacement";
    const picture = createOffice({}).callCommandResult(() => true);
    delete window.Asc.scope.picture;
    await flushCommands();
    const beforeCaptureReply = [...commands];
    confirmCell(true);
    await flushCommands();
    const beforeSnapshot = [...commands];
    pending.get("snapshot")("https://office.example.test/snapshot.xlsx");
    expect(await capture).toBe("https://office.example.test/snapshot.xlsx");
    await flushCommands();
    pending.get("command")(true);
    expect(await picture).toBe(true);
    expect(beforeCaptureReply).toEqual([undefined]);
    expect(beforeSnapshot).toEqual([undefined]);
    expect(commands).toEqual([undefined, "replacement"]);
  } finally {
    globalThis.window = previous;
  }
});

test("a timed-out native reply cannot overwrite the next command's callback", async () => {
  const previous = globalThis.window;
  const timers = new Set();
  const replies = [];
  globalThis.window = {
    Asc: {
      plugin: {
        callCommand(_command, _close, _recalculate, done) {
          replies.push(done);
        },
      },
    },
    // oxlint-disable-next-line prefer-await-to-callbacks -- Fake native deadline stores timer callbacks.
    clearTimeout: (callback) => timers.delete(callback),
    // oxlint-disable-next-line prefer-await-to-callbacks -- Fake native deadline stores timer callbacks.
    setTimeout(callback, delay) {
      expect(delay).toBe(15_000);
      timers.add(callback);
      return callback;
    },
  };
  try {
    const office = createOffice({});
    const timedOut = office.callCommandResult(() => "first").catch(String);
    const queued = office
      .executeMethodResult("SetEditingRestrictions", ["readOnly"])
      .catch(String);
    await flushCommands();
    for (const fire of timers) {
      fire();
    }
    for (const result of await Promise.all([timedOut, queued])) {
      expect(result).toContain("ตัวแก้ไขไม่ตอบสนอง กรุณาลองอีกครั้งก่อนปิดหน้านี้");
    }
    await expect(office.callCommandResult(() => "blocked")).rejects.toThrow(
      "ตัวแก้ไขไม่ตอบสนอง"
    );
    expect(replies).toHaveLength(1);
    replies[0]("late");
    await flushCommands();
    const resumed = office.callCommandResult(() => "resume");
    await flushCommands();
    replies[1]("resumed");
    expect(await resumed).toBe("resumed");
  } finally {
    globalThis.window = previous;
  }
});
