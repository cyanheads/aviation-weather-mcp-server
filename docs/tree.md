# aviation-weather-mcp-server - Directory Structure

Generated on: 2026-12-27 18:18:40

```text
aviation-weather-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── patches/
│   └── @cyanheads%2Fmcp-ts-core@0.13.29.patch
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── aviation-weather-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   ├── definitions/
│   │   │   │   └── aviation-preflight-brief.prompt.ts
│   │   │   └── route-weather-boxes.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── aviation-find-stations.tool.ts
│   │       │   ├── aviation-get-advisories.tool.ts
│   │       │   ├── aviation-get-airmets.tool.ts
│   │       │   ├── aviation-get-area-forecast.tool.ts
│   │       │   ├── aviation-get-metar.tool.ts
│   │       │   ├── aviation-get-pireps.tool.ts
│   │       │   ├── aviation-get-taf.tool.ts
│   │       │   └── aviation-get-winds-aloft.tool.ts
│   │       ├── format-degrees.ts
│   │       ├── format-sky-condition.ts
│   │       ├── result-page.ts
│   │       └── station-batch.ts
│   ├── services/
│   │   └── aviation-weather/
│   │       ├── advisory-products.ts
│   │       ├── airmet-products.ts
│   │       ├── area-forecast.ts
│   │       ├── aviation-weather-service.ts
│   │       ├── awc-limits.ts
│   │       ├── bbox.ts
│   │       ├── gfs-grib.ts
│   │       ├── gfs-grid.ts
│   │       ├── gfs-profile.ts
│   │       ├── gfs-winds.ts
│   │       ├── history-anchor.ts
│   │       ├── metar-remarks.ts
│   │       ├── pirep-clouds.ts
│   │       ├── pirep-intensity.ts
│   │       ├── station-airports.ts
│   │       ├── station-snapshot.ts
│   │       ├── supported-states.ts
│   │       ├── taf-history.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   ├── env-probe.mjs
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── airports.json
│   │   ├── gfs.ts
│   │   └── stations.cache.json.gz
│   ├── prompts/
│   │   └── aviation-preflight-brief.prompt.test.ts
│   ├── resources/
│   ├── scripts/
│   │   └── clean-mcpb.test.ts
│   ├── services/
│   │   └── aviation-weather/
│   │       ├── advisory-products.test.ts
│   │       ├── aviation-weather-service.test.ts
│   │       ├── bbox.test.ts
│   │       ├── gfs.test.ts
│   │       ├── optional-reads.test.ts
│   │       ├── station-additions.test.ts
│   │       └── supported-states.test.ts
│   └── tools/
│       ├── advisory-scaling.test.ts
│       ├── aviation-find-stations.tool.test.ts
│       ├── aviation-get-advisories.tool.test.ts
│       ├── aviation-get-airmets.tool.test.ts
│       ├── aviation-get-area-forecast.tool.test.ts
│       ├── aviation-get-metar.tool.test.ts
│       ├── aviation-get-pireps.tool.test.ts
│       ├── aviation-get-taf.tool.test.ts
│       ├── aviation-get-winds-aloft.tool.test.ts
│       ├── format-degrees.test.ts
│       ├── format-sky-condition.test.ts
│       ├── station-case.test.ts
│       ├── station-completeness.test.ts
│       ├── station-expansion.test.ts
│       ├── taf-history.test.ts
│       └── tool-input-contract.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
