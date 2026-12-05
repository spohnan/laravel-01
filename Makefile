.DEFAULT_GOAL := help

IMAGE      ?= laravel-app
BUILD_ARGS := $(shell grep -E '^[A-Z_]+=' versions.env | sed 's/^/--build-arg /')
# Target another stack, e.g. a rehearsal: make deploy STACK=Laravel01Rehearsal POSTGRES=17
CDK_CONTEXT = $(if $(STACK),-c stackName=$(STACK)) $(if $(POSTGRES),-c postgresVersion=$(POSTGRES))

.PHONY: help install clean setup dev check fmt image run diff deploy db-upgrade

help: ## List targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-10s %s\n", $$1, $$2}'

install: node_modules infra/node_modules ## Install Node deps for the app and infra/

clean: ## Remove all Rust and Node build artifacts and installed deps
	cargo clean
	rm -rf node_modules .vite public/build public/hot bootstrap/ssr
	rm -rf infra/node_modules infra/cdk.out

setup: ## First-time app init (inside the dev container)
	./ec2-init.sh --stage 3

dev: node_modules ## Run server, queue worker and Vite with reload
	npm run dev

check: install ## Everything CI checks: fmt, clippy, tests, types, frontend lint, cdk-nag
	cargo fmt --check
	cargo clippy --all-targets --locked -- -D warnings
	cargo test --locked
	npm run types:check
	npm run check
	cd infra && npx cdk synth --quiet

fmt: node_modules ## Auto-fix formatting (Rust + frontend)
	cargo fmt
	npm run check:fix

image: ## Build the production scratch image
	docker build $(BUILD_ARGS) -t $(IMAGE) .

run: ## Run the image, e.g. make run ARGS="migrate --force"
	docker run --rm -it -p 8000:8000 --env-file .env.production $(IMAGE) $(ARGS)

diff: infra/node_modules ## Show what deploy would change in AWS
	cd infra && npx cdk diff $(CDK_CONTEXT)

deploy: infra/node_modules ## Build the image and deploy it to AWS (see README)
	cd infra && npx cdk deploy $(CDK_CONTEXT)

node_modules: package-lock.json
	npm ci
	@touch $@

db-upgrade: infra/node_modules ## Major PostgreSQL upgrade via blue/green, e.g. make db-upgrade TO=19
	STACK=$(STACK) infra/db-upgrade.sh upgrade $(TO)

infra/node_modules: infra/package-lock.json
	npm --prefix infra ci
	@touch $@
