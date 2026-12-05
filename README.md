# laravel-01

A [Laravel for Rust](https://laravel.com/rust/docs) app with an Inertia + React + TypeScript + Tailwind frontend. Development happens in a dev container; production ships as a static binary in a `FROM scratch` image, built for **arm64**.

Toolchain and service versions (Rust, Node, Postgres, the `laravel` CLI) live in [versions.env](versions.env) and are shared by the dev container, the Dockerfile and CI.

## Set up an EC2 dev box

[ec2-init.sh](ec2-init.sh) takes a fresh Amazon Linux instance to a running dev container. Run it twice; it detects which stage you're at.

Use a Graviton instance (e.g. `t4g.medium` or larger, 4 GB+ RAM) with at least 30 GB of disk (50 GB recommended).

1. **On the new instance** — installs git, clones the repo to `~/laravel-01`, installs Docker with current buildx/compose, then offers to reboot:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/spohnan/laravel-01/main/ec2-init.sh | bash
   ```

2. **After the reboot** — connect with VS Code Remote-SSH, open `~/laravel-01`, and run **Dev Containers: Reopen in Container**.

3. **In the dev container terminal** — creates `.env`, generates the app key, installs npm packages and runs migrations:

   ```bash
   ./ec2-init.sh        # or: make setup
   ```

Use `./ec2-init.sh --stage N` to force a stage, or `--help` for details.

## Development

Common tasks have a `make` target; run `make` on its own to list them.

Inside the dev container (Postgres runs alongside it at `127.0.0.1:5432`):

```bash
laravel dev          # server + queue worker + Vite, with reload → http://localhost:8000
laravel migrate      # run migrations
laravel list         # all app commands
```

`make dev` and `npm run dev` do the same as `laravel dev`, and `cargo run -- <command>` works if the `laravel` CLI isn't installed.

```bash
make check   # everything CI checks: cargo fmt, clippy, tests, TypeScript, frontend lint, cdk-nag
make fmt     # auto-fix Rust and frontend formatting
```

## Production build

The [Dockerfile](Dockerfile) compiles a fully static musl binary, builds the frontend assets, and copies both into a `FROM scratch` image. The binary is the entrypoint, so every app command runs directly against the packaged build.

```bash
make image                       # build the image as laravel-app
make run                         # serve it on http://localhost:8000
make run ARGS="migrate --force"  # run any app command in the image
make run ARGS=queue:work
```

`make run` reads its configuration from `.env.production`, which is not committed. Create it from [.env.example](.env.example) and set at least:

- `APP_KEY` — a production key (`laravel key:generate --show`)
- `APP_URL`
- `DATABASE_URL` — must be reachable from inside the container; `127.0.0.1` refers to the container itself

The image has no shell. It serves a health check at `GET /up`; probe it from the orchestrator or with `curl localhost:8000/up`.

## Deploy to AWS

[infra/](infra/) is an AWS CDK app that runs the production image on ECS Fargate (arm64) behind an Application Load Balancer, with RDS PostgreSQL. `make deploy` builds the image from this checkout, pushes it, and rolls it out.

Two ECS services run processes from the same image. The app service runs one task; `migrate` runs first and the others start only if it succeeds:

| Container | Command |
| --- | --- |
| `migrate` | `migrate --force`, then exits |
| `web` | serves HTTP on port 8000, health-checked at `/up` |
| `worker` | `queue:work --concurrency=4` |

The scheduler service runs `schedule:work` in its own small task.

A deploy starts the new app task, and with it the migrations, before stopping the old one, so `web` has no downtime and migrations never run concurrently. Keep migrations compatible with the previous release: old and new code share the database while the tasks overlap, and a failed deploy rolls back the code but not the migrations. Once the app service is stable, the scheduler is stopped and then restarted on the new version, so scheduled tasks never run twice. Any task due in that gap of about a minute is skipped.

Scale up by raising `cpu`/`memory` in [infra/cdk.json](infra/cdk.json). To scale out, make `web` autoscale and move migrations to a deploy step.

[cdk-nag](https://github.com/cdklabs/cdk-nag) checks the stack against the AWS Solutions rules whenever it's synthesized, so a finding fails `make check`, `make diff` and `make deploy`. Fix it, or acknowledge it on the construct with the reason it doesn't apply, as [infra/lib/app-stack.ts](infra/lib/app-stack.ts) does for the current exceptions.

Sessions, cache and queue use the database. There's no NAT gateway: tasks sit in public subnets with public IPs but accept traffic only from the load balancer, and the database is in isolated subnets.

### First deploy

You need AWS credentials in the environment (for example `AWS_PROFILE`, or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`) and Docker.

1. Store a production app key in Secrets Manager as `laravel-01/app-key`:

   ```bash
   aws secretsmanager create-secret --name laravel-01/app-key --secret-string "$(laravel key:generate --show)"
   ```

2. Bootstrap CDK in the account and region, once:

   ```bash
   make infra/node_modules && (cd infra && npx cdk bootstrap)
   ```

3. Deploy:

   ```bash
   make diff     # optional: preview the changes
   make deploy
   ```

   The `Url` output is the app's address; logs are in the CloudWatch group in the `LogGroup` output.

Without a domain, the app serves plain HTTP on the load balancer's address. For HTTPS, issue an ACM certificate for your domain in the same region, then deploy with:

```bash
cd infra && npx cdk deploy -c domainName=app.example.com -c certificateArn=arn:aws:acm:...
```

and point the domain at the `LoadBalancerDns` output. Put both values in `infra/cdk.json` to keep them.

RDS runs the same PostgreSQL major version as dev and CI, `POSTGRES_VERSION` in `versions.env`. Check that RDS offers a version before raising it.

The database has deletion protection and snapshots on delete. To tear everything down, disable deletion protection on the instance first, then run `cd infra && npx cdk destroy`.

### Upgrading PostgreSQL

Major upgrades go through RDS blue/green deployments: RDS builds an upgraded copy (green), keeps it in sync through logical replication, then switches the endpoint over. Connections fail for about a minute, instead of the database being offline for the whole upgrade. CloudFormation can't run blue/green, so [infra/db-upgrade.sh](infra/db-upgrade.sh) drives it, deploying the stack between steps:

```bash
make db-upgrade TO=19
```

It upgrades in as many hops as RDS needs to reach the target, each to the newest version RDS offers on the way. It stops to ask before each step that interrupts the database or deletes anything:

- **Reboot (first upgrade only):** logical replication takes effect after a reboot, with a minute or two of downtime.
- **Switchover:** once green is in sync. Waiting here is fine: answer no, and run the same command later to continue. **Don't deploy until the upgrade finishes**, because logical replication doesn't copy schema changes, so a migration would only reach the old database. To back out before switchover, run `infra/db-upgrade.sh abort`.
- **Delete the old instance:** after switchover. A final snapshot is kept.

At the end it sets `POSTGRES_VERSION` in `versions.env`. Commit that, and rebuild the dev container, so dev and CI run the same version. `infra/db-upgrade.sh status` shows where a blue/green deployment is.

Every table needs a primary key, since logical replication can't copy updates or deletes on tables without one. Raising `POSTGRES_VERSION` without `make db-upgrade` upgrades in place instead, with the database offline for the whole upgrade.

#### Rehearsing on a separate stack

`STACK` deploys a separate copy of everything, and `POSTGRES` sets its PostgreSQL major version. To rehearse an upgrade before running it on real data:

```bash
make deploy STACK=Laravel01Rehearsal POSTGRES=17
make db-upgrade STACK=Laravel01Rehearsal TO=18
```

A stack other than the one in [infra/cdk.json](infra/cdk.json) leaves `versions.env` alone, so keep passing `POSTGRES` when deploying it. Without `POSTGRES`, the deploy would upgrade the database in place to the version in `versions.env`. To remove it, disable deletion protection on its database, then run `cd infra && npx cdk destroy -c stackName=Laravel01Rehearsal`.

## CI

[.github/workflows/docker.yml](.github/workflows/docker.yml) runs on arm64 runners. It runs `make check` (format, lint, tests against Postgres, TypeScript, frontend lint and cdk-nag), then builds the `linux/arm64` image and runs it as a smoke test. Nothing is pushed: `make deploy` has CDK build the image and push it to the ECR repository created by `cdk bootstrap`.

## License

[MIT](LICENSE.md)
