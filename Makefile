# Makefile — Ventero (cervantes-compute)
SHELL := /bin/bash
.PHONY: setup dev down backend-export-openapi frontend-gen-client lint test check

setup:
	cd backend && uv sync --all-groups
	cd frontend && pnpm install

dev:
	docker compose -f deploy/compose/docker-compose.yml up --build

down:
	docker compose -f deploy/compose/docker-compose.yml down -v

# Regenerate OpenAPI contract from backend app, then TS client.
export-openapi:
	cd backend && uv run python -m scripts.export_openapi

gen-api-client: export-openapi
	bash scripts/gen-api-client.sh

lint:
	cd backend && uv run ruff check .
	cd backend && uv run mypy src
	cd frontend && pnpm lint

test:
	cd backend && uv run pytest
	cd frontend && pnpm test

check:
	cd frontend && pnpm check
