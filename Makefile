# File: Makefile
# Purpose: Developer entrypoints for Ventero (cervantes-compute SvelteKit app).
# Backlinks: README.md, Dockerfile, deploy/compose/docker-compose.yml, deploy/helm/cervantes-compute
# Last: 2025-12-30

SHELL := /bin/bash
.PHONY: setup dev down build start check lint test test\:e2e db\:generate db\:migrate db\:seed docker\:build docker\:push helm\:lint helm\:template

setup:
	bun install --frozen-lockfile --ignore-scripts

dev:
	docker compose -f deploy/compose/docker-compose.yml up --build

down:
	docker compose -f deploy/compose/docker-compose.yml down -v

build:
	bun run build

start:
	NODE_ENV=production HOST=0.0.0.0 PORT=3000 node build/index.js

check:
	bun run check

lint:
	bun run lint

test:
	bun run test

test\:e2e:
	bun run test:e2e

db\:generate:
	bun run db:generate

db\:migrate:
	bun run db:migrate

db\:seed:
	bun run db:seed

docker\:build:
	docker build -t cervantes-compute:$${TAG:-dev} .

docker\:push:
	@test -n "$${IMAGE:-}" || { echo "IMAGE is required (e.g. ghcr.io/eduardez/cervantes-compute:0.1.0)"; exit 1; }
	docker push "$${IMAGE}"

helm\:lint:
	helm lint deploy/helm/cervantes-compute

helm\:template:
	helm template cervantes-compute deploy/helm/cervantes-compute
