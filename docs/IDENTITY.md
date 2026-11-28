# Identity: passkeys and OIDC SSO

The WebAuthn and OIDC verifiers have been in `src/identity/` since the identity
milestone, but no HTTP route reached them. This page records what is now wired,
what an operator has to configure, and the one caveat that remains.

## What is wired

`src/routes/identity.ts` is mounted by `createBankRouter` and serves:

| Route | Auth | What it does |
| --- | --- | --- |
| `POST /api/auth/passkey/register/options` | Bearer | Starts passkey enrolment for the signed-in session. Returns creation options plus an opaque `registrationId`. |
| `POST /api/auth/passkey/register/verify` | Bearer | Verifies the attestation against the stored challenge and enrols the credential for that user. |
| `POST /api/auth/passkey/login/options` | none | Starts a login. Returns request options plus an opaque `loginId`; the allow-list is scoped to the user's credential ids when `email` is supplied. |
| `POST /api/auth/passkey/login/verify` | none | Verifies the assertion, enforces the signature counter, and returns the same session token and CSRF cookie the password login returns. |
| `GET /api/auth/oidc/start?provider=<issuer>&redirectTo=<path>` | none | Generates a per-attempt `state`, `nonce` and PKCE verifier and returns the provider authorization URL. |
| `GET /api/auth/oidc/callback?code=&state=` | none | Exchanges the code, verifies the ID token (issuer, audience, nonce, expiry, JWKS signature), provisions or matches the user, and returns a session token. |

Both route groups delegate verification to `EnterpriseIdentityService`; the
handlers own no cryptography. Every failure — unknown, reused, expired or
mismatched challenge, unknown credential, non-advancing counter, unreachable
provider, bad nonce or expired ID token — is answered with **401 and no token**.

### Challenge handling

Passkey challenges are generated server-side and stored with the user they were
issued to. The client only ever gets an opaque ceremony id, so it cannot choose
the challenge it signs over. Each id is consumed on first use whether the
verification succeeds or fails, so a replayed id is refused rather than
re-verified. Challenges expire after 5 minutes.

OIDC `state` and `nonce` are generated per login attempt, held for 10 minutes,
and the `state` is dropped the moment a callback presents it.

### Sessions

Passkey login and the OIDC callback mint their token through
`BankAuthService.issueVerifiedSession`, which uses the same HMAC signing path,
the same session shape and the same 8-hour TTL as password login, then issue the
same CSRF cookie via `issueCSRFCookie`. `AuthSession.method` records
`webauthn_passkey` or `oidc_sso` so audit and compliance events can tell the
login paths apart. There is no second session format.

## What an operator must configure

WebAuthn relying party (defaults: `localhost`, `Abundance Bank`,
`http://localhost:3000` — fine for local development, wrong for production):

| Variable | Value |
| --- | --- |
| `WEBAUTHN_RP_ID` | Effective domain of the console, e.g. `app.abundance.bank` (no scheme, no port). |
| `WEBAUTHN_RP_NAME` | Display name shown by the authenticator. |
| `WEBAUTHN_ORIGIN` | Exact origin the browser will be on, e.g. `https://app.abundance.bank`. Must match `clientDataJSON.origin` byte for byte, including the port. |

OIDC: providers are registered in-process with `registerOIDCProvider`, which
takes the issuer and client values from your IdP (Okta, Google Workspace, Azure
AD):

```ts
identity.registerOIDCProvider({
  issuer: 'https://acme.okta.com',            // must match the token's iss claim
  clientId: process.env.OIDC_CLIENT_ID!,
  clientSecret: process.env.OIDC_CLIENT_SECRET!,
  authorizationEndpoint: 'https://acme.okta.com/oauth2/v1/authorize',
  tokenEndpoint: 'https://acme.okta.com/oauth2/v1/token',
  userInfoEndpoint: 'https://acme.okta.com/oauth2/v1/userinfo',
  jwksUri: 'https://acme.okta.com/oauth2/v1/keys',
  redirectUri: 'https://app.abundance.bank/api/auth/oidc/callback',
  scopes: ['openid', 'email', 'profile'],
});
```

The redirect URI registered at the IdP must be the callback route above exactly.
Roles come from `groups`/`roles` claims (`admin|owner|sponsor` → sponsoring
member, `finance|treasury|approver` → treasury approver, `fleet|operator|robot`
→ fleet operator, otherwise viewer). A user's local role is assigned when they
are first provisioned and is not re-derived from later tokens.

## The caveat that remains

**The passkey credential store and the OIDC user map are in memory
(`Maps` on `EnterpriseIdentityService`), not in PostgreSQL — even when
`DATABASE_URL` is set.** Consequences:

- Enrolled passkeys and provisioned OIDC users do not survive a restart, so
  every operator who enrolled a passkey has to enrol again after a deploy.
- A fleet of more than one process does not share credentials: a passkey
  enrolled through one instance is unknown to the others.

The OIDC ceremony is the exception: `state`, its `nonce` and its PKCE verifier
live in `oidc_states` (`src/db/oidc-state-store.ts`, migration `017`), written
before the redirect and redeemed with a `DELETE … RETURNING` filtered on
`expires_at`. A flow started on one instance can therefore be finished on any
other, exactly once, and a restart mid-redirect does not strand the user. Passkey
challenges remain per-process, so a WebAuthn login still needs sticky sessions or
a shared store.

Persisting the other two (credentials and provisioned subjects) behind
`DATABASE_URL` is the remaining work. Until then passkeys and OIDC are usable for
a single long-running instance, and the table above is what an operator
overriding the defaults must set.
