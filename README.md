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
make check   # everything CI checks: cargo fmt, clippy, tests, TypeScript, frontend lint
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

One task runs every process from the same image. `migrate` runs first; the others start only if it succeeds:

| Container | Command |
| --- | --- |
| `migrate` | `migrate --force`, then exits |
| `web` | serves HTTP on port 8000, health-checked at `/up` |
| `worker` | `queue:work --concurrency=4` |
| `scheduler` | `schedule:work` |

The service runs exactly one task, so the scheduler never runs twice and migrations never run concurrently. A deploy starts the new task, and with it the migrations, before stopping the old one, so keep migrations compatible with the previous release. Scale up by raising `cpu`/`memory` in [infra/cdk.json](infra/cdk.json). To scale out, split `web` onto its own autoscaled service and move migrations to a deploy step.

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

## CI

[.github/workflows/docker.yml](.github/workflows/docker.yml) runs on arm64 runners. It runs `make check` (format, lint, tests against Postgres, TypeScript and frontend lint), then builds the `linux/arm64` image and runs it as a smoke test. Nothing is pushed: `make deploy` has CDK build the image and push it to the ECR repository created by `cdk bootstrap`.

## License

[MIT](LICENSE.md)
