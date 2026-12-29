.DEFAULT_GOAL := help

BUN ?= bun
TARGET ?= $(HOME)/.gemini/config/plugins/agy-butler
PORT ?= 4789

.PHONY: help setup typecheck build-ui test validate validate-repo install uninstall status standalone-ui clean

##@ General

help: ## Show grouped help for all targets
	@awk 'BEGIN {FS = ":.*##"; printf "\n\033[1magy-butler\033[0m — Persistent project coordinator plugin for Google Antigravity (Bun + TypeScript)\n\nUsage:\n  make \033[36m<target>\033[0m\n"} \
		/^[a-zA-Z0-9_-]+:.*?##/ { printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2 } \
		/^##@/ { printf "\n\033[1m%s\033[0m\n", substr($$0, 5) } ' $(MAKEFILE_LIST)

##@ Development & Verification

setup: ## Install TypeScript 7.1 and @types/bun dev dependencies
	$(BUN) install

typecheck: ## Run strict TypeScript 7.1 type checking
	$(BUN) run typecheck

build-ui: ## Bundle Command Center frontend TypeScript via Bun
	$(BUN) run build:ui

test: ## Build UI and run all unit & integration tests (bun test)
	$(BUN) run test

validate: ## Strictly validate the installed global plugin directory
	agy plugin validate --strict "$(TARGET)"

validate-repo: ## Validate plugin structure in the current workspace
	agy plugin validate .

##@ Install & Run

install: ## Build UI, install clean runtime payload, and run strict validation
	$(BUN) scripts/install.ts --target="$(TARGET)"

uninstall: ## Remove installed plugin directory (preserves plugin_data)
	$(BUN) scripts/install.ts --uninstall --target="$(TARGET)"

status: ## List discovered Antigravity plugins on this machine
	agy plugin list

standalone-ui: ## Start standalone preview Command Center (http://127.0.0.1:$(PORT)/full)
	$(BUN) run build:ui && $(BUN) sidecars/butler/main.ts --standalone-port=$(PORT)

##@ Cleanup

clean: ## Remove generated UI bundle
	$(BUN) -e "import {rmSync} from 'node:fs'; rmSync('sidecars/butler/app.js', {force:true});"
