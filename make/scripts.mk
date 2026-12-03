.PHONY: script-public-export script-check-doc-format script-typescript-suite script-host-drift script-render-review script-statusline-demo script-plugin-boundary script-mutation-check script-mutation-gate script-version script-host-update

script-host-update: ## Invoke host-update.py; HOST_UPDATE_CHECK=1 reports drift instead of repairing it
	$(PYTHON) scripts/host-update.py $(if $(HOST_UPDATE_CHECK),--check,--write) $(foreach dir,$(HOST_CONFIG_DIRS),--config-dir "$(dir)")

script-version: ## Write the pane's version constant from the manifest; --check refuses drift
	$(PYTHON) scripts/version.py $(if $(VERSION_CHECK),--check,)

script-public-export: ## Invoke public-export.py with PUBLIC_TREE and EXPORT_MODE
	@set -euo pipefail; test -n "$(PUBLIC_TREE)" || { echo 'Set PUBLIC_TREE to a separate output directory'; exit 2; }
	$(PYTHON) scripts/public-export.py --destination "$(PUBLIC_TREE)" $(EXPORT_MODE)

script-check-doc-format: ## Invoke check-doc-format.py on this source tree
	$(PYTHON) scripts/check-doc-format.py --root "$(ROOT)"

script-typescript-suite: ## Invoke typescript-suite.py with the configured Node and SUITE
	@set -euo pipefail; test -n "$(SUITE)" || { echo 'Set SUITE to the TypeScript suite to run'; exit 2; }
	$(PYTHON) scripts/typescript-suite.py --node "$(NODE)" --suite "$(SUITE)"

script-host-drift: ## Invoke host-drift.py against the configured declaration
	$(PYTHON) scripts/host-drift.py --declaration "$(HOST_DECLARATION)" $(if $(HOST_DECLARATION_MAY_BE_ABSENT),--allow-unavailable,)

script-render-review: ## Invoke render-review.py with the configured output
	$(PYTHON) scripts/render-review.py --out "$(REVIEW_OUT)"

script-statusline-demo: ## Invoke statusline-demo.py, with a recorded payload via STATUSLINE_PAYLOAD
	$(PYTHON) scripts/statusline-demo.py $(if $(STATUSLINE_PAYLOAD),--payload "$(STATUSLINE_PAYLOAD)",) --width "$(STATUSLINE_WIDTH)"

script-plugin-boundary: ## Invoke plugin-boundary.py on this source tree
	$(PYTHON) scripts/plugin-boundary.py --plugins "$(ROOT)/plugins"

script-mutation-gate: ## Run the gate: plan, measure what changed, record every slice, judge
	@set -euo pipefail; test -f scripts/mutation-gate.py || { echo 'Unavailable: the gate that writes mutation receipts is kept with the private checkout; this tree carries the harness, which is `make mutants-measure`.' >&2; exit 2; }
	$(PACED)$(PYTHON) scripts/mutation-gate.py

script-mutation-check: ## Invoke mutation-check.py on a copy of this tree; pick mutants with MUTANTS, bound each suite with MUTATION_SUITE_TIMEOUT
	$(PYTHON) scripts/mutation-check.py --root "$(ROOT)" --node "$(NODE)" $(if $(MUTATION_SUITE_TIMEOUT),--timeout "$(MUTATION_SUITE_TIMEOUT)",) $(foreach id,$(MUTANTS),--only $(id))
