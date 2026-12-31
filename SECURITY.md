# Security

## Report a vulnerability

Report a vulnerability privately through GitHub: open the repository's Security tab and click "Report a vulnerability". The report is visible only to the maintainers. Do not open a public issue for a vulnerability.

The page at https://abx.thebenmeadows.com/ and the Worker in `worker/` are both in scope.

## Checks that run

- **Checks** (`.github/workflows/checks.yml`, every pull request and push to main): syntax checks of the page scripts, the schema, "Depends on", Files and mint-listing cases, the Worker tests, the browser type check, and a full site build.
- **Live data** (`.github/workflows/live-data.yml`, daily): checks the published `contracts.json`, `abx-owners.json` and `files.json` against `schema/`.
- **Scorecard** (`.github/workflows/scorecard.yml`, weekly and on push to main): the OpenSSF Scorecard checks, with results on the Security tab.
- **CodeQL** code scanning, turned on in the repository settings.
- **Dependabot** (`.github/dependabot.yml`): weekly update pull requests for the npm lockfiles in `worker/` and `tools/` and for the pinned actions, 7 days after each release.

Dependabot does not read every advisory database. The npm lockfiles were last checked with osv-scanner on 2026-12-31 and had no known advisories.

## Known, accepted risks

None at present.
