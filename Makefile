.DEFAULT_GOAL := help

IMAGE      ?= laravel-app
BUILD_ARGS := $(shell grep -E '^[A-Z_]+=' versions.env | sed 's/^/--build-arg /')

.PHONY: help setup dev check fmt image run diff deploy

help: ## List targets
	@grep -E '^[a-z]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-7s %s\n", $$1, $$2}'

setup: ## First-time app init (inside the dev container)
	./ec2-init.sh --stage 3

dev: ## Run server, queue worker and Vite with reload
	npm run dev

check: ## Everything CI checks: fmt, clippy, tests, types, frontend lint
	cargo fmt --check
	cargo clippy --all-targets --locked -- -D warnings
	cargo test --locked
	npm run types:check
	npm run check

fmt: ## Auto-fix formatting (Rust + frontend)
	cargo fmt
	npm run check:fix

image: ## Build the production scratch image
	docker build $(BUILD_ARGS) -t $(IMAGE) .

run: ## Run the image, e.g. make run ARGS="migrate --force"
	docker run --rm -it -p 8000:8000 --env-file .env.production $(IMAGE) $(ARGS)

diff: infra/node_modules ## Show what deploy would change in AWS
	cd infra && npx cdk diff

deploy: infra/node_modules ## Build the image and deploy it to AWS (see README)
	cd infra && npx cdk deploy

infra/node_modules: infra/package-lock.json
	npm --prefix infra ci
	@touch $@
