# Sanctions screening (OpenSanctions yente)

Abundance Bank screens every KYB applicant — the legal entity and each beneficial
owner — against OpenSanctions data served by a **self-hosted
[yente](https://github.com/opensanctions/yente)** instance. `yente` is the MIT
licensed match-making service behind the hosted OpenSanctions API; running it
on-premises means counterparty names never leave the deployment.

This replaced a simulation. The old path matched names against three hard-coded
strings and always answered "clear" when nothing matched, including when no
provider was configured. It is gone.

## What is real now

- `src/compliance/sanctions.ts` — `SanctionsScreener`, an HTTP client for
  yente's `POST /match/<dataset>` endpoint. It sends a FollowTheMoney
  query-by-example (`Person` with name aliases, date of birth and country;
  `Company` with name aliases and jurisdiction) and reads back ranked candidates
  with `id`, `caption`, `datasets`, `score` and the matched name from
  `explanations.name_match`.
- One dataset scope: `default`, which is yente's full deduplicated collection.
  `default` is what OpenSanctions recommends over per-list scoping, because
  listing sources also carry secondary entities that are not themselves
  designated.
- One topic filter: `sanction`, `sanction.linked`, `debarment`. Scoping by topic
  rather than dataset name is the documented way to avoid treating unlisted
  secondary names as designations.
- A configurable score threshold, `SANCTIONS_THRESHOLD`, default **0.85**.
  Candidates **at or above** it are hits. The same number is sent upstream as
  `threshold` and enforced again locally on the returned score.
- Explicit failure: see *Failure semantics* below.
- Both the KYB path (`ComplianceService.submitKYBApplication`) and the
  compliance summary (`GET /api/bank/compliance/summary`) use this screener. The
  summary reports `sanctionsScreening.mode`, `configured`, `threshold`,
  `dataset`, `unavailableRefusals` and `lastUnavailableReason`, so an auditor can
  see whether screening is actually switched on.

## What the operator must run

1. **Bring up the index and the API.** `docker-compose.yml` defines `index`
   (ElasticSearch) and `yente` (pinned to `ghcr.io/opensanctions/yente:5.5.0`).
   The index is not shipped with the image. On first start yente downloads and
   indexes the dataset — expect **5-10 minutes**, and size the host for
   **10-30 GB of disk** and **4-16 GB of memory** for the index, plus roughly
   800 MB for the API process. SSD-backed storage is what makes `/match`
   usable.

   To pre-build the index once and keep it in the `abundance_sanctions_index`
   volume instead of paying that cost on first request:

   ```bash
   docker compose run --rm yente yente reindex
   ```

   `yente reindex` is the current command name (yente 5.x). Older 3.x
   documentation calls it `yente index`.

2. **Point the API at it.** `SANCTIONS_YENTE_URL` — `http://localhost:8000` for a
   host process, `http://yente:8000` from inside compose. The compose `abundance`
   service already sets this.

3. **Choose the data license.** The yente *code* is MIT. The OpenSanctions
   *data* is free for non-commercial use; commercial use needs a data license
   from <https://www.opensanctions.org/licensing/>. The compose file ships the
   civic manifest for non-commercial runs. For commercial use, set
   `YENTE_MANIFEST: /app/manifests/commercial.yml` and
   `OPENSANCTIONS_DELIVERY_TOKEN` to the token from
   <https://www.opensanctions.org/account/bulk/>.

4. **Keep the index fresh.** yente reindexes on its own hourly schedule
   (`YENTE_AUTO_REINDEX`, on by default). With it off, run `yente reindex`
   yourself on a schedule — a stale index is a silent compliance gap, and nothing
   in this repository detects staleness for you.

## Configuration

| Variable | Meaning |
|---|---|
| `SANCTIONS_MODE` | `yente` (default when unset) or `disabled`. |
| `SANCTIONS_YENTE_URL` | Base URL of the yente instance. Required unless mode is `disabled`. |
| `SANCTIONS_THRESHOLD` | Hit threshold in `(0, 1]`. Default `0.85`. |

`SANCTIONS_MODE=disabled` is **refused when `NODE_ENV=production`**: a
production deployment cannot silently turn screening off. Outside production it
disables screening, which means screening does not happen, which means the
treasury refuses the operation — see below. `SANCTIONS_THRESHOLD` outside
`(0, 1]` is a configuration error, not a silent fallback to the default.

## Failure semantics: unavailable means refuse

`ScreeningUnavailableError` is thrown whenever screening did not actually run:

- yente unreachable (connection refused, DNS failure, TLS failure);
- no answer within the client timeout (**5 seconds**, one attempt, no retries —
  a struggling service gets no retry storm);
- any non-2xx response, including the 503s yente returns while its index is
  still loading;
- a body that is not JSON, is missing `responses.q.results`, or contains a
  candidate without a string id and numeric score;
- screening disabled by configuration, or misconfigured (`SanctionsConfigError`,
  which the service surfaces as unavailable).

The compliance service records the refusal as a `sanctions_unavailable` event
with outcome `blocked` and `requiresReview: true`, then rethrows. Because the
KYB application is only created after screening returns, a refusal means **no
application exists**, the entity is not onboarded, and no treasury is opened for
it. There is no code path in which a failed screen is recorded as "clear", and
`matchFound` is never inferred from silence.

A recorded hit cannot be approved away either: `reviewKYBApplication` rejects an
`approved` decision when the stored screening found a match.

## What this does not do

This is sanctions screening against OpenSanctions datasets. It is **not a KYB
vendor**:

- **No UBO resolution.** Beneficial owners are screened because the applicant
  lists them. Nothing here discovers ownership chains, verifies that the list is
  complete, or resolves corporate structures.
- **No document verification.** No identity documents, registry filings, or
  liveness checks are validated. `taxId` is not checked against a registry.
- **No ongoing monitoring.** Screening runs at submission only. If an entity is
  designated after onboarding, nothing re-screens it. Continuous monitoring is a
  separate product (and a separate obligation).
- **No adjudication.** A hit is a candidate, not a finding. Scores are
  probabilistic; a match at 0.9 can be the wrong person. Reviewing hits against
  the entity's identifiers is an analyst's job, and the entity's other
  identifiers are only as good as what the applicant supplied.
- **No adverse media, no PEP classification by default.** The topic filter
  covers sanctions and debarment. PEP and adverse-media data are in OpenSanctions
  datasets but are deliberately not part of this screen.
- **No staleness detection.** If the index stops updating, screening keeps
  answering with old data and looks healthy.
