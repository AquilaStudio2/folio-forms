#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

# Use the Docker-backed Local app's PostgreSQL and ONLYOFFICE, never a forwarded port.
[[ -z ${DOCKER_HOST:-} || $DOCKER_HOST == unix://* ]]
[[ $(docker context inspect --format '{{(index .Endpoints "docker").Host}}') == unix://* ]]
pg=folio-forms-dev-postgres-1
office=folio-forms-dev-onlyoffice-1
compose_root=$(cd ../.. && pwd -P)
for container in "$pg" "$office"; do
  [[ $(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$container") == "$compose_root" ]]
done
[[ $(docker port "$pg" 5432/tcp) == 127.0.0.1:5433 ]]
[[ $(docker port "$office" 80/tcp) == 127.0.0.1:8081 ]]
[[ $(docker inspect --format '{{.Config.Image}}' "$office") == folio-onlyoffice:9.4.0.1 ]]
docker exec "$pg" sh -ec '
  exists=$(psql -U "$POSTGRES_USER" -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '\''folio_typed_acceptance'\''")
  if [ "$exists" != 1 ]; then createdb -U "$POSTGRES_USER" folio_typed_acceptance; fi
'

# Separate RustFS instance and bucket. These credentials are synthetic and bind only to localhost.
rust=folio-typed-acceptance-rustfs
if ! docker inspect "$rust" >/dev/null 2>&1; then
  docker run -d --name "$rust" -p 127.0.0.1:19090:9000 \
    -e RUSTFS_ACCESS_KEY=folio-typed-acceptance \
    -e RUSTFS_SECRET_KEY=synthetic-typed-acceptance-secret \
    -e RUSTFS_CONSOLE_ENABLE=false rustfs/rustfs:1.0.0-rc.6 >/dev/null
fi
[[ $(docker port "$rust" 9000/tcp) == 127.0.0.1:19090 ]]
[[ $(docker inspect --format '{{.Config.Image}}' "$rust") == rustfs/rustfs:1.0.0-rc.6 ]]
bucket=$(curl --noproxy '*' --silent --show-error --retry 3 --retry-all-errors \
  --retry-delay 1 --output /dev/null --write-out '%{http_code}' \
  --aws-sigv4 'aws:amz:us-east-1:s3' \
  -u 'folio-typed-acceptance:synthetic-typed-acceptance-secret' \
  -X PUT 'http://127.0.0.1:19090/folio-typed-acceptance')
[[ $bucket == 200 || $bucket == 409 ]]

bun -e '
  const localDevDb = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1"].includes(localDevDb.hostname) ||
      localDevDb.port !== "5433" || localDevDb.pathname !== "/folio_forms") {
    throw new Error("Expected Docker-backed Local development database settings");
  }
  localDevDb.hostname = "127.0.0.1";
  localDevDb.pathname = "/folio_typed_acceptance";
  const env = {
    ...process.env,
    DATABASE_URL: localDevDb.href,
    ONLYOFFICE_DOCUMENT_BASE_URL: "http://host.docker.internal:18187",
    ONLYOFFICE_INTERNAL_URL: "http://127.0.0.1:8081",
    ONLYOFFICE_URL: "http://localhost:8080",
    RUN_TYPED_XLSX_WORKFLOW: "1",
    RUSTFS_ACCESS_KEY_ID: "folio-typed-acceptance",
    RUSTFS_BUCKET: "folio-typed-acceptance",
    RUSTFS_ENDPOINT: "http://127.0.0.1:19090",
    RUSTFS_REGION: "us-east-1",
    RUSTFS_SECRET_ACCESS_KEY: "synthetic-typed-acceptance-secret",
  };
  for (const key of Object.keys(env)) {
    if (/^(ECM_|LEGACY_SSO_|ONGOING_|PDMS_|X_ONGOING_)/u.test(key)) delete env[key];
  }
  const migrate = Bun.spawn(
    [process.execPath, "--no-env-file", "run", "--cwd", "../../packages/db", "db:migrate"],
    { env, stderr: "pipe", stdout: "pipe" }
  );
  // Prisma may print configuration on failure; do not expose inherited local credentials.
  const [code] = await Promise.all([
    migrate.exited, new Response(migrate.stderr).text(), new Response(migrate.stdout).text(),
  ]);
  if (code !== 0) throw new Error("Migrations failed for isolated Local database");
  const test = Bun.spawn(
    [process.execPath, "--no-env-file", "test", "test/http/typed-xlsx-workflow.test.ts"],
    { env, stderr: "inherit", stdout: "inherit" }
  );
  process.exit(await test.exited);
'
