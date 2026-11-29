# convenr architecture

This document describes the code in the repository now. The [roadmap](roadmap.md) and the [specifications](spec/) explain intent; where intent and code differ, the diagrams here follow the code. The [public API](public-api.md) describes the HTTP contract in detail.

## 1. Runtime and entry points

One Next.js application serves the web pages, Server Actions, the public REST API and the internal routes. There is no second backend over the same database.

```mermaid
flowchart LR
    subgraph Browser["Browser or client"]
        UI["Pages and client components"]
        Forms["Forms and Server Actions"]
        ApiClient["External API client or SDK"]
    end

    subgraph App["One Next.js application"]
        Proxy["proxy.ts<br/>i18n, CSP, Referrer-Policy, browser cookie renewal"]
        Pages["App Router pages<br/>React Server Components / HTML"]
        Actions["Server Actions"]
        PublicApi["/api/v1 route handlers"]
        InternalApi["Internal routes<br/>/api/auth, /api/live, /api/maintenance,<br/>/api/health, /api/unsubscribe"]
        Reference["/{locale}/api<br/>API reference page"]
        OpenApi["server/api/openapi.ts<br/>Zod schemas -> OpenAPI 3.1"]
        Server["apps/web/src/server<br/>use cases and data access"]
        Domain["apps/web/src/domain<br/>pure rules"]
        Database["apps/web/src/db<br/>Drizzle, schema, migrations"]
        Auth["Better Auth<br/>optional accounts"]
        Mail["Notifications and outbox"]
    end

    subgraph External["External services and artifacts"]
        Postgres[("PostgreSQL")]
        Smtp["SMTP server"]
        Providers["Google / GitHub OAuth"]
        Scheduler["GitHub Actions maintenance"]
        Sdks["packages/sdk-ts<br/>packages/sdk-python"]
    end

    UI -->|"GET /{locale}/..."| Proxy
    Proxy --> Pages
    Forms -->|"POST to the page"| Proxy
    Proxy --> Actions
    UI -->|"SSE with push"| InternalApi
    UI -->|"version polling"| Actions
    ApiClient --> PublicApi
    Pages --> Server
    Actions --> Server
    PublicApi --> Server
    PublicApi --> OpenApi
    Reference --> OpenApi
    InternalApi --> Server
    InternalApi -->|"only /api/auth"| Auth
    Server --> Domain
    Server --> Database
    Server --> Mail
    Auth --> Database
    Auth --> Providers
    Database --> Postgres
    Mail --> Smtp
    Scheduler -->|"POST /api/maintenance"| InternalApi
    OpenApi -.->|"generation"| Sdks
```

`proxy.ts` applies only to paths outside `/api`. The public API therefore neither reads nor renews the browser cookie and sets its own CORS and cache headers.

### Why

One deployment unit and one database mean one place to deploy, secure and migrate. The entry points differ only in how a caller authenticates; they call the same server functions, so a rule cannot be implemented differently for the web and the API. [ADR 0001](adr/0001-technology-stack.md) records the decision against a second backend. In general, a shared server layer keeps authorization and validation from drifting between interfaces that were written at different times.

## 2. Layers and ownership of rules

Pages, Server Actions and the route handlers that implement product behavior use the same server functions. The health route and the startup migrator talk to PostgreSQL directly because they check or prepare the database rather than product behavior. Domain rules are pure and know nothing about HTTP or PostgreSQL.

```mermaid
flowchart TB
    subgraph Entry["Entry points"]
        Rsc["Server Components / pages"]
        Sa["Server Actions"]
        Rest["/api/v1 route handlers"]
        Other["Product route handlers"]
        Health["/api/health<br/>database check"]
    end

    subgraph Http["Public API HTTP adapter"]
        Guard["endpoint / securedEndpoint"]
        Validation["Zod request and response schemas"]
        Mapping["mapping.ts"]
    end

    subgraph UseCases["Server use cases"]
        Events["events.ts / manage.ts"]
        Participants["participants.ts / responses.ts"]
        Final["final.ts"]
        Identity["session.ts / holder.ts / secrets.ts"]
        Accounts["auth.ts / ownership.ts"]
        Live["live.ts"]
        Notifications["notifications.ts / outbox.ts"]
        Maintenance["maintain.ts / maintenance.ts"]
    end

    subgraph Core["Domain and persistence"]
        Rules["domain/*<br/>schedule, grid, best windows, retention, calendar"]
        Db["db/client.ts<br/>one pool per process"]
        Schema["db/schema.ts<br/>explicit Drizzle queries"]
        Sql[("PostgreSQL")]
    end

    Rsc --> UseCases
    Sa --> UseCases
    Rest --> Guard
    Guard --> Validation
    Validation --> Mapping
    Mapping --> UseCases
    Other --> UseCases
    Health --> Sql
    UseCases --> Rules
    UseCases --> Db
    Db --> Schema
    Schema --> Sql
    Accounts -->|"Better Auth adapter"| Sql
```

Product reads and writes go through the server layer. Two infrastructure paths import the database client directly: `apps/web/src/app/api/health/route.ts` runs a one-statement check, and `apps/web/src/instrumentation-node.ts` applies migrations. The Better Auth adapter writes to its own tables; our reads of those tables stay explicit ([ADR 0009](adr/0009-accounts-with-better-auth.md)).

### Why

Drizzle is used as a typed SQL query builder, not as an ORM with lazy loading. Queries are written where they are read, migrations are SQL files, and the statements stay reviewable ([ADR 0001](adr/0001-technology-stack.md)). In general, an explicit query cannot hide an extra round trip or generate a query nobody has inspected, which matters when one developer maintains the whole system.

Pure domain functions take values and return values. In general, that makes a rule testable without a running server or database and reusable by an entry point that did not exist when the rule was written. Keeping I/O at the edge is what lets the web and the API share behavior instead of sharing only names.

## 3. Identity and trust boundaries

The web uses an HttpOnly cookie and Server Actions. The public API reads bearer tokens from the `Authorization` header and never reads the browser cookie.

```mermaid
flowchart LR
    subgraph Web["Web session"]
        Browser["Browser"]
        BrowserCookie["__Host-convenr-key<br/>HttpOnly, Secure, SameSite=Lax"]
        AccountCookie["Better Auth session cookie<br/>HttpOnly, Secure, SameSite=Lax"]
        WebEntry["Pages and Server Actions"]
        Holder["currentHolder / currentVisitor"]
    end

    subgraph Api["Public API"]
        Client["API client"]
        Admin["cva_ admin secret"]
        Participant["cvp_ participant token"]
        Secured["securedEndpoint"]
        SecretCheck["secretKind + hash lookup"]
    end

    subgraph Authorization["Access result"]
        Anonymous["Anonymous reads and join"]
        Own["Own participant / me"]
        Manage["Manage an event"]
        Owner["Owner of an event through an account"]
    end

    Browser --> BrowserCookie
    Browser --> AccountCookie
    BrowserCookie --> WebEntry
    AccountCookie --> WebEntry
    WebEntry --> Holder
    Holder --> Anonymous
    Holder --> Own
    Holder --> Owner

    Client --> Admin
    Client --> Participant
    Admin --> Secured
    Participant --> Secured
    Secured --> SecretCheck
    SecretCheck --> Own
    SecretCheck --> Manage
```

On the web the admin secret is sent in a Server Action body; in the API it is sent as `Authorization: Bearer cva_...`. The web derives a participant token as HMAC-SHA-256 of the browser key and event id; an API client holds a `cvp_...` token. An account can manage an event it owns without an admin secret, but an anonymous API client never gets an account created for it.

### Why

The two boundaries have different threat models. A browser can present a cookie on the first render, so the cookie is HttpOnly and a derived token keeps the long-lived key on the server instead of in page storage ([ADR 0008](adr/0008-browser-identity-cookie.md)). An API client has no cookie and may run in a server process, so its credential is a typed bearer secret in a header ([ADR 0004](adr/0004-api-credentials.md), [ADR 0003](adr/0003-identifiers-and-secrets.md)). In general, each client class gets one credential transport that fits it, rather than accepting either form everywhere and weakening both.

## 4. Event data model

A public id is separate from internal UUIDs and database keys. Secrets and passwords are stored only as hashes.

```mermaid
erDiagram
    events ||--o{ participants : "contains"
    events ||--o{ poll_options : "offers"
    participants ||--o{ participant_tokens : "has tokens"
    participants ||--o{ dated_availability : "answers with"
    participants ||--o{ weekday_availability : "answers with"
    participants ||--o{ poll_availability : "answers with"
    poll_options ||--o{ poll_availability : "has answers"

    events {
        text id PK
        text name
        text description
        text kind
        text day_mode
        text reference_zone
        text admin_secret_hash
        bigint version
        text final_state
        timestamptz final_start
        timestamptz final_end
        integer final_sequence
        text owner_id FK
        timestamptz kept_until
    }

    participants {
        uuid id PK
        text public_id UK
        text event_id FK
        text display_name
        text name_key
        text password_hash
        text account_id FK
    }

    participant_tokens {
        text token_hash PK
        uuid participant_id FK
    }

    dated_availability {
        uuid participant_id FK
        timestamptz slot_start
        text level
    }

    weekday_availability {
        uuid participant_id FK
        smallint weekday
        smallint minute
        text level
    }

    poll_options {
        text event_id FK
        text id
        timestamptz start
        timestamptz end
    }

    poll_availability {
        uuid participant_id FK
        text event_id FK
        text option_id FK
        text level
    }
```

Database constraints carry the invariants together with the model: `events.kind` decides the shape of the schedule, `final_state` requires both ends of a chosen final time, `kept_until = infinity` requires an owner, and a poll answer names the same event as both its participant and its option. A dated slot is a UTC instant; a weekday slot is an ISO day of week and a minute of day, following [ADR 0002](adr/0002-time-representation.md).

### Why

An instant and a wall-clock time are different values. Conflating them makes an event move when clocks change or when a viewer is in another zone, which is the failure [ADR 0002](adr/0002-time-representation.md) and [ADR 0011](adr/0011-dated-grid-from-the-server.md) exist to prevent. In general, storing each kind of time in its own shape makes the conversion explicit at the one boundary where it belongs.

Secrets are hashed because a long random value does not need a slow hash, while a human password does ([ADR 0003](adr/0003-identifiers-and-secrets.md)). In general, a foreign key or a check constraint is enforced for every writer, including one that does not exist yet, while an application rule is enforced only where it is called.

## 5. Accounts, notifications and asynchronous work

```mermaid
erDiagram
    auth_users ||--o{ auth_sessions : "has sessions"
    auth_users ||--o{ auth_accounts : "has providers"
    auth_users ||--o{ auth_passkeys : "has passkeys"
    auth_users ||--o| account_settings : "has at most one setting"
    auth_users ||--o{ account_notifications : "chooses"
    auth_users ||--o{ event_notifications : "chooses for an event"
    auth_users ||--o{ response_digests : "has digests"
    auth_users ||--o{ outbox_emails : "has a queue"
    auth_users o|--o{ participants : "may link"
    auth_users o|--o{ events : "may own"
    auth_users ||--o| organizers : "has at most one rating"
    events ||--o{ event_notifications : "configures"
    events ||--o{ response_digests : "groups"
    events ||--o{ outbox_emails : "notifies"

    auth_users {
        text id PK
        text email UK
        boolean email_verified
    }

    auth_sessions {
        text id PK
        text token UK
        text user_id FK
        timestamptz expires_at
    }

    auth_accounts {
        text id PK
        text provider_id
        text account_id
        text user_id FK
    }

    auth_verifications {
        text id PK
        text identifier
        text value
        timestamptz expires_at
    }

    auth_passkeys {
        text id PK
        text user_id FK
        text credential_id
        text public_key
    }

    account_settings {
        text account_id PK
        text locale
    }

    account_notifications {
        text account_id FK
        text kind
        boolean enabled
    }

    event_notifications {
        text account_id FK
        text event_id FK
        text kind
        boolean enabled
    }

    response_digests {
        text account_id FK
        text event_id FK
        timestamptz sent_at
        text_array waiting
    }

    outbox_emails {
        bigint id PK
        text account_id FK
        text event_id FK
        jsonb message
        smallint attempts
        timestamptz next_attempt_at
    }

    email_counts {
        text key
        timestamptz hour
        integer count
    }

    organizers {
        text account_id PK
        text first_event_id
        timestamptz first_created_at
        timestamptz second_created_at
        timestamptz counted_at
    }

    usage_counts {
        date day
        text metric
        smallint bucket
        integer count
    }
```

The outbox stores no email address. It reads the address and locale at send time, so a message disappears with the account or its notification settings. `email_counts` has no foreign key to an account because its key is either an HMAC of an address or the instance-wide total. `auth_verifications` has no direct foreign key to a user. Aggregated metrics do not name an event.

### Why

Accounts are optional and sit behind Better Auth, whose adapter owns its five tables; our code reads them with explicit queries ([ADR 0009](adr/0009-accounts-with-better-auth.md)). In general, keeping an external identity provider behind one adapter limits the part of the system that has to track its schema changes.

A durable outbox turns a slow, fallible operation into a local write. The request that changed the event is not the request that has to deliver an email, so a mail outage cannot roll back a response. The lease is committed before the send and the row is deleted afterwards, so a process that stops in between can send the same message again. A send that fails is retried after a delay and the row is dropped after five attempts. In general, a queue with bounded retries makes both outcomes explicit: a later pass resumes unfinished work, and a message that keeps failing stops consuming the queue.

## 6. Write, outbox and email delivery

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant R as Route / Server Action
    participant S as Server use case
    participant D as PostgreSQL
    participant O as Outbox
    participant M as SMTP

    U->>R: change an event, response or final time
    R->>S: validated operation
    S->>D: write transaction
    S->>D: insert notification into outbox_emails
    D-->>S: commit
    S-->>R: operation result
    R-->>U: response
    R->>O: after() / sendSoon()
    O->>D: claim a due message
    O->>M: send
    alt sent
        O->>D: delete the message
    else temporary failure
        O->>D: attempts + 1, next_attempt_at
        Note over O,D: the next maintenance pass retries
    end
```

`maintain()` first counts usage and purges expired data, then, with accounts on, queues due digests and reminders and delivers the queue. One pass sends at most 50 messages.

### Why

The mail send happens after the response, with `after()` or `sendSoon()`, so a visitor is not waiting on an SMTP server. In general, separating the commit from the side effect keeps the transaction short and makes a retry meaningful: the message is still in the database when the network fails. The bounded batch lets a function on a platform with a time limit resume in the next pass instead of overrunning it.

## 7. Operating modes

The diagram shows paths backed by code and workflows. The actual environment values of a hosted instance are not part of the repository.

```mermaid
flowchart TB
    subgraph Container["Container / long-lived Node.js process"]
        CStart["instrumentation-node.ts"]
        CMigrate["applyMigrations under an advisory lock"]
        CTimer["maintain at start and every hour"]
        CPush["LIVE_UPDATES=push<br/>SSE through LISTEN"]
        CDb[("PostgreSQL")]
        CStart --> CMigrate
        CStart --> CTimer
        CMigrate --> CDb
        CTimer --> CDb
        CPush -->|"DATABASE_LISTEN_URL"| CDb
    end

    subgraph Vercel["Vercel / short-lived functions"]
        VStart["instrumentation-node.ts<br/>VERCEL=1"]
        VSkip["no migrations or timer"]
        VPool["DATABASE_URL<br/>pooled connection"]
        VPoll["LIVE_UPDATES=poll<br/>following ADR 0006"]
        VDb[("Neon PostgreSQL")]
        VStart --> VSkip
        VPool --> VDb
        VPoll --> VPool
    end

    subgraph Ci["GitHub Actions"]
        Check["check job<br/>lint, types, tests, OpenAPI, SDK, build"]
        E2e["e2e job<br/>Playwright"]
        Sdk["sdk-acceptance job<br/>TypeScript and Python"]
        Bun["bun job<br/>unit tests and build"]
        Compose["compose job<br/>image and compose stack"]
        Migrate["migrate job<br/>scripts/migrate.mts<br/>DATABASE_URL_UNPOOLED"]
        Deploy["deploy job<br/>Vercel CLI"]
        Schedule["maintenance.yml<br/>every hour"]
        Vitals["vitals.yml<br/>weekly Lighthouse and INP benchmark"]
    end

    Check --> Migrate
    E2e --> Migrate
    Sdk --> Migrate
    Bun --> Migrate
    Compose --> Migrate
    Migrate --> VDb
    Migrate --> Deploy
    Deploy --> Vercel
    Schedule -->|"Authorization Bearer MAINTENANCE_SECRET"| Vercel
```

`compose.yaml` starts the web and PostgreSQL. The web process applies migrations and starts maintenance itself. On Vercel, CI migrates before deploy and maintenance is called by an external workflow through `POST /api/maintenance`, following [ADR 0005](adr/0005-vercel-deployment.md) and [ADR 0010](adr/0010-maintenance-route.md). The route exists only when `MAINTENANCE_SECRET` is set. `vitals.yml` runs weekly against a separate production build and does not block deploy.

### Why

A long-lived process can own a timer and a `LISTEN` connection; a short-lived function cannot. Choosing the live-update transport per instance avoids paying for streams on a host that bills by invocation and provisioned memory ([ADR 0006](adr/0006-live-updates.md)). In general, stateful and scheduled work belongs where the platform can keep it; a platform without that ability calls an explicit endpoint instead of pretending to have a timer. Migrations run before the code that needs them and only add before they remove, so a rollback still has a working schema.

## 8. Public and internal HTTP interfaces

| Interface | Purpose | Authentication | In OpenAPI |
| --- | --- | --- | --- |
| `/api/v1/*` | Public REST API | anonymous, `cva_`, `cvp_` | Yes |
| `/api/v1/openapi.json` | OpenAPI 3.1 document | anonymous | Yes |
| `/{locale}/api` | Localized reference page | anonymous | Yes, as HTML |
| `/api/auth/*` | Better Auth, passkeys, providers | session cookie | No |
| `/api/live/{id}` | SSE stream of event versions | anonymous | No |
| `/api/maintenance` | Run the maintenance pass | `MAINTENANCE_SECRET` | No |
| `/api/health` | Application and database check | anonymous | No |
| `/api/unsubscribe` | One-click unsubscribe | signed value | No |
| Server Actions | Basis of web forms | cookie / session / admin secret in body | No |

Only the first two rows are HTTP routes with a versioned contract. The internal routes can change without an SDK regeneration because nothing outside the application promises them.

## Why this design ages well

- **One rule, one implementation.** Pages, Server Actions and the API call the same use cases, so a behavior added for one client is available to the others without a port.
- **Impossible states have no representation.** Tagged values, database constraints and strict request schemas turn "this combination should never happen" into something the type system or the database rejects.
- **The contract has one source.** Zod schemas validate requests and generate OpenAPI, and both SDKs are generated from that document. The [public API](public-api.md) page explains the chain.
- **Verification is deterministic.** Formatting, lint, types, tests, schema checks, SDK freshness and byte budgets run in `mise run check`; timing benchmarks are kept out of the blocking path.

## Sources

- `apps/web/src/app/`: pages and route handlers. Server Actions are in `apps/web/src/server/` as `*-actions.ts`.
- `apps/web/src/server/`: use cases, authentication, notifications, maintenance and the API's HTTP adapter.
- `apps/web/src/domain/`: rules without I/O.
- `apps/web/src/db/schema.ts` and `apps/web/drizzle/`: tables and migrations.
- `apps/web/src/server/api/openapi.ts`, `apps/web/src/server/api/schemas.ts` and `apps/web/openapi.json`: the public API contract.
- `apps/web/src/instrumentation-node.ts`, `apps/web/src/proxy.ts`, `compose.yaml`, `apps/web/vercel.json`, `.github/workflows/ci.yml`, `.github/workflows/maintenance.yml` and `.github/workflows/vitals.yml`: runtime and deployment.
- Accepted [ADRs](adr/) for the decisions behind the stack, time, secrets, credentials, deployment, live updates, browser identity, accounts, maintenance and grid layout.
