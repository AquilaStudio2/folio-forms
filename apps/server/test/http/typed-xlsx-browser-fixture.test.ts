import { test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  acceptanceWorkbook,
  seedAcceptance,
} from "../fixtures/typed-xlsx-acceptance";

const local = (key: string, port: string, pathname: string) => {
  const url = new URL(process.env[key] ?? "");
  if (
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.port !== port ||
    url.pathname !== pathname
  ) {
    throw new Error(`${key} is not the expected local development service`);
  }
};

// Run from apps/server against the Docker-backed local development stack only.
test.skipIf(process.env.SEED_TYPED_XLSX_BROWSER !== "1")(
  "seed synthetic typed XLSX with private credentials for local browser acceptance",
  async () => {
    local("DATABASE_URL", "5433", "/folio_forms");
    local("RUSTFS_ENDPOINT", "9000", "/");
    const fixture = await seedAcceptance(acceptanceWorkbook());
    const directory = await mkdtemp(
      path.join(tmpdir(), "folio-typed-browser-")
    );
    const handoff = path.join(directory, "handoff.json");
    await writeFile(
      handoff,
      `${JSON.stringify(
        {
          ...fixture,
          fillUrl: `http://localhost:8080/forms/${fixture.publicId}/fill`,
          resultsUrl: "http://localhost:8080/admin/results",
        },
        null,
        2
      )}\n`,
      { flag: "wx", mode: 0o600 }
    );
    console.log(`Private Local browser handoff: ${handoff}`);
  }
);
