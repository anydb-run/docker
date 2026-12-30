# AnyDB PostgreSQL (`anydb/pg`)

PostgreSQL 19 on Debian 13 glibc with the `anydb_pgext` extension pre-installed, providing compact unsigned integer types (`u8`, `u16`, `u32`, `u64`), `vector` distance search, and fixed-size binary hash types (`hash16`, `hash32`).

- Source: https://github.com/anydb-run/anydb
- Docker orchestration: https://github.com/anydb-run/docker
- Website: https://anydb.run
- License: MulanPSL-2.0

## Quick Start

```sh
docker run -d --name anydb-pg \
  -e POSTGRES_PASSWORD="change-me" \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_DB=anydb \
  -p 127.0.0.1:45432:5432 \
  -v pg_data:/var/lib/postgresql \
  anydb/pg:latest
```

## Docker Compose

```yaml
services:
  pg:
    image: anydb/pg:latest
    restart: unless-stopped
    environment:
      POSTGRES_DB: anydb
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}"
    ports:
      - "127.0.0.1:45432:5432"
    volumes:
      - pg_data:/var/lib/postgresql

volumes:
  pg_data:
```

## Persistent Storage and Mounts

- `/var/lib/postgresql`: PostgreSQL 19 data volume root (the cluster directory lives under `/var/lib/postgresql/19/docker`). Mount a named volume (`pg_data:/var/lib/postgresql`) or a host bind mount (`./data/pg:/var/lib/postgresql`).
- Do not mount directly to `/var/lib/postgresql/data` on PostgreSQL 19; use `/var/lib/postgresql` so major version subdirectories work as expected.

## Running User and Permissions

The official PostgreSQL image initializes data files as the `postgres` user (UID `999`, GID `999`).

- Named volumes are initialized automatically with the right ownership.
- For host bind mounts, create the directory and assign ownership (`chown -R 999:999 ./data/pg`) or run with `--user "$(id -u):$(id -g)"` if your environment maps users accordingly.

## Environment Variables and Credentials

- `POSTGRES_PASSWORD` (required): Password for the initial superuser account.
- `POSTGRES_USER` (optional, default `postgres`): Initial superuser name.
- `POSTGRES_DB` (optional, default matches `POSTGRES_USER`; set to `anydb` in Compose examples): Database created on first startup.

## Extension Initialization

On an empty data directory, the init script runs:

```sql
CREATE EXTENSION IF NOT EXISTS anydb_pgext;
```

Existing volumes are not re-initialized. To enable the extension in an existing database or any newly created database, run:

```sh
psql -h 127.0.0.1 -p 45432 -U postgres -d your_db -c "CREATE EXTENSION IF NOT EXISTS anydb_pgext;"
```

## Verify

```sh
psql -h 127.0.0.1 -p 45432 -U postgres -d anydb \
  -c "SELECT '255'::u8, '[1,2]'::vector, '\\x00112233445566778899aabbccddeeff'::hash16;"
```

Supported platforms: `linux/amd64` and `linux/arm64`.
