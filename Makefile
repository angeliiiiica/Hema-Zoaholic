.PHONY: all setup backend frontend check test integration run
all: backend frontend

setup:
	./scripts/blood pkg fetch --frozen

backend: setup
	mkdir -p target
	./scripts/blood build -o target/zoaholic

frontend:
	cd frontend && npm ci --ignore-scripts --no-fund --no-audit && npm run build
	node scripts/console-licenses.mjs

check: setup
	./scripts/blood check
	./scripts/blood lint

test: setup
	./scripts/blood test

integration: backend
	./tests/run-http.sh

run: all
	./target/zoaholic
