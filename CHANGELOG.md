# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- XAF 3.1 and 3.2.1 (auditfile-spec 0.0.4): `AuditfileVersion.Financial.V3_1` and `V3_2_1`. The 3.2.1 XSD has no keys or
  references, so a 3.2.1 file gets no reference checks (XAF-R003).
- Custom dialects and views at runtime, in the format of auditfile-spec: `Auditfile.dialects.add(version, json)` and
  `Auditfile.views.add(json)`, with `remove` and `clear` (`DialectRegistry`, `ViewRegistry`). They appear after the
  built-in ones in `AuditfileVersion.dialects`, `views` and `findView`.
- TypeScript declarations in the package (`types/`), generated from the JSDoc.
- Release workflow: npm Trusted Publishing with provenance, dist-tags `latest`, `next` and `release-X.Y`.
- Typed row accessors (`getString`, `getDecimal`, `getInteger`, `getDate`, `getDateTime`, `getTime`, `getBoolean`, `has`) that check the column type, also with a column looked up once.
- Report counts per severity that include diagnostics left out of a full list; errors take the place of infos and warnings.
- Cancellation in the scan and load phases; XAF-S006 (missing required field) in unverified mode; XAF-X004 for a part of a
  split file in another encoding than the first part.
- Dialect actions, view aggregates and view operators are checked when the definitions are loaded.
- `DialectAction`, `ViewAggregate` and `ViewOperator` constants.
- Views: joins with `alternatives` (`ViewJoin.alternatives`) and the `pseudonym` operation (`ViewOperator.Pseudonym`,
  `ViewValue.prefix`); the views `ledger` and `ledger_pseudonymized`.
- Streaming reader for XAF and related audit files, ported from auditfile-dotnet with the same API in JavaScript style:
  `Auditfile.read`, `validate`, `scan` and `open`, `AuditfileSource`, `AuditfileVersion`, `AuditfileSchema` with JSON round-trip,
  sinks and `MemorySink`, views (`ViewDefinition.run`, `MemorySink.run`).
- Version resolution (forced, registry, alias, resolver), scan and load phases, split audit files, dialect corrections,
  key and reference checks, XAF business rules, diagnostics in Dutch and English.
- Streaming XSD validator for the XSD subset of auditfile-spec, including identity constraints.
- Exact decimals (`Decimal`) for amounts.
- Security: DTDs refused, embedded-only XSD resolution, depth and diagnostic limits, caller-owned streams left open.

### Fixed
- A split audit file whose parts are complete audit files (each with its own root element, header and company) is read
  as one, instead of failing with XAF-X001: the header and company come from the first part, repeated master data is
  merged by key, every part adds its own transactions, and each part is validated and checked against its own counts
  and totals. A later part with another root element gives XAF-V005.
