# Documentation guide

## Current development and release workflow

- [Project overview](../README.md)
- [Contributor guide](../CONTRIBUTING.md)
- [Agent instructions](../AGENTS.md)
- [Handoff and ownership map](handoff.md)
- [Import, report and reconciliation API](import-workflow.md)
- [Release readiness and evidence boundaries](release-readiness.md)
- [Latest recorded local qualification](qualification/latest.json)
- [Workflow performance smoke benchmark](benchmark-workflow.md)
- [Data provenance and redistribution](../data/LICENSE.md)

## Accounting and implementation references

- [Architecture](architecture.md)
- [Accounting foundations](accounting-foundations.md)
- [Tax-lot and foundation accounting](foundation-accounting.md)
- [Storage](storage.md)
- [Report bundle](report-bundle.md)
- [Bond calendars](bond-calendars.md)
- [API request examples](api-examples.http)
- [Asset validation process](asset-validation-process.md)
- [Black-box scenario validation](black-box-scenario-validation.md)
- [Workload design](workload-design.md)

The implementation and current tests determine supported behavior. Some older reference pages describe earlier narrower profiles or routes. Consult current schemas and qualification evidence before assuming a historical example covers a new instrument or convention.

## Historical research notes

The repository originated in a research workspace with independent candidate archives, mutation campaigns and timing reports. Pages such as `astra-candidate.md`, `optimization-decisions.md`, `api-optimization.md`, `report-search-loop.md`, `system-research.md` and `instrument-admission.md` describe those campaigns. Links into `artifacts/` and `experiments/` identify historical evidence that is not shipped in the public source package. They are not missing runtime dependencies or current release certificates.

Do not copy historical speedup or validation claims into current release notes without reproducing them for the current source and workload. New measurements should write a fresh receipt with the source revision, fixture hashes, commands and runtime.
