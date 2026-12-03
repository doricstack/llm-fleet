.PHONY: quality lint typecheck violations doc-format plugin-boundary version version-check pane-image pane-image-check pane-gif pane-gif-check

quality: lint doc-format violations plugin-boundary version-check pane-image-check pane-gif-check ## Run the implemented scaffold quality checks

pane-image: ## Draw the README's pane image from the SVG beside it
	$(PYTHON) scripts/render-pane-image.py

pane-image-check: ## Refuse a README image that is not the picture of the committed SVG
	$(PYTHON) scripts/render-pane-image.py --check

pane-gif: ## Draw the README's looping pane demo from the sample readings
	$(PYTHON) scripts/render-pane-gif.py

pane-gif-check: ## Refuse a demo GIF that is not drawn from the committed readings
	$(PYTHON) scripts/render-pane-gif.py --check

version: ## Write the pane's version constant from the manifest
	$(MAKE) script-version
	@echo 'A version the host installed does not follow the tree: run make host-update, then restart the sessions that need it.'

version-check: ## Refuse a version written anywhere but the manifest, or generated stale from it
	$(MAKE) script-version VERSION_CHECK=1

lint: ## Check Python indentation using the standard-library linter
	$(PYTHON) -m tabnanny scripts tests config plugins

typecheck: ## Run TYPECHECK when a runtime typechecker has been configured
	@set -euo pipefail; test -n "$(TYPECHECK)" || { echo 'Unavailable: no runtime typechecker is configured; set TYPECHECK.' >&2; exit 2; }
	$(TYPECHECK)

violations: export-leak-check ## Scan exported paths and content against publication policy

doc-format: script-check-doc-format ## Check instruction paragraphs, punctuation, and root targets

plugin-boundary: script-plugin-boundary ## Refuse a plugin module that imports outside its own folder
