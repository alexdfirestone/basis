# Security

This project is a research-stage accounting service. It has not received a comprehensive security assessment and does not claim production or multi-tenant isolation.

The command-line server binds to localhost by default. Its read and write bearer-token checks are enabled through `PORTFOLIO_READ_TOKEN` and `PORTFOLIO_WRITE_TOKEN`; an unset token configuration is suitable only for a trusted local environment. Production exposure requires an appropriate authentication boundary, TLS, authorization, resource limits, logging policy and operational review. Keep SQLite databases, imported account data and generated reports outside public source control.

## Reporting a vulnerability

Use [Basis's private vulnerability-reporting channel](https://github.com/alexdfirestone/basis/security/advisories/new) if the maintainer has enabled it. Otherwise contact the repository owner through an available private channel before disclosing exploit details. No dedicated security email or response-time commitment has been established yet.

Include the affected revision, minimal reproduction, expected and observed behavior, and impact. Use synthetic records and remove credentials, account identifiers and confidential documents. Do not run disruptive tests against deployments you do not own or administer.

## Maintenance status

There is no published security-supported release series yet. Maintainers should document supported versions and a private reporting contact before a production release. Qualification of accounting results is separate from security review.
