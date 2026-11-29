# convenr public API

The public API has base path `/api/v1`, contract version `1` and an OpenAPI `3.1.1` description. The authoritative inventory is `apps/web/openapi.json`, generated from the Zod schemas and the hand-maintained list of operations in `apps/web/src/server/api/openapi.ts`. The [architecture](architecture.md) page shows where this API sits among the other entry points.

`/api/auth/*`, `/api/live/*`, `/api/maintenance`, `/api/health`, `/api/unsubscribe` and Server Actions are not part of it. Accounts are not part of `/api/v1`: the API does not require an account, but protected operations use bearer tokens.

## 1. Endpoint map

Labels inside the diagram are relative to `/api/v1`. `anonymous` means no bearer token is sent. Reading needs only the public event id; joining may also need the participant's password.

```mermaid
flowchart TB
    Client["API client / TypeScript SDK / Python SDK"] --> Api["/api/v1"]

    subgraph Events["events"]
        Create["POST /events<br/>anonymous"]
        Read["GET /events/{id}<br/>anonymous"]
        Update["PATCH /events/{id}<br/>admin cva_"]
        Delete["DELETE /events/{id}<br/>admin cva_"]
        PickFinal["PUT /events/{id}/final<br/>admin cva_"]
        ClearFinal["DELETE /events/{id}/final<br/>admin cva_"]
        Calendar["GET /events/{id}/final.ics<br/>anonymous"]
        Windows["GET /events/{id}/windows<br/>anonymous"]
    end

    subgraph Participants["participants"]
        Join["POST /events/{id}/participants<br/>anonymous"]
        Remove["DELETE /events/{id}/participants/{participantId}<br/>admin cva_"]
        Me["GET /events/{id}/participants/me<br/>participant cvp_"]
        Leave["DELETE /events/{id}/participants/me<br/>participant cvp_"]
        Availability["PUT /events/{id}/participants/me/availability<br/>participant cvp_"]
        SetPassword["PUT /events/{id}/participants/me/password<br/>participant cvp_"]
        RemovePassword["DELETE /events/{id}/participants/me/password<br/>participant cvp_"]
    end

    subgraph Description["description"]
        OpenApi["GET /openapi.json<br/>anonymous"]
    end

    Api --> Create
    Api --> Read
    Api --> Update
    Api --> Delete
    Api --> PickFinal
    Api --> ClearFinal
    Api --> Calendar
    Api --> Windows
    Api --> Join
    Api --> Remove
    Api --> Me
    Api --> Leave
    Api --> Availability
    Api --> SetPassword
    Api --> RemovePassword
    Api --> OpenApi
```

### Why

The API is split along the same resources as the server use cases, so a client can learn one group and infer the next. The three access levels map to the three trust boundaries in the [architecture](architecture.md): a public id, an admin secret and a participant token. Keeping the reference document under the same base path makes a client able to discover the contract from a known address.

## 2. Complete operation inventory

| Operation | Method and path | Access | Success | Conditions and headers |
| --- | --- | --- | --- | --- |
| `createEvent` | `POST /events` | anonymous | `201` `CreatedEvent`, `Location` | Returns the admin secret, `Cache-Control: no-store` |
| `getEvent` | `GET /events/{id}` | anonymous | `200` `Event`, `ETag` | `If-None-Match` returns `304` |
| `updateEvent` | `PATCH /events/{id}` | admin `cva_` | `200` `Event`, `ETag` | `If-Match` returns `412`; lost availability returns `409` |
| `deleteEvent` | `DELETE /events/{id}` | admin `cva_` | `204` | No body |
| `pickFinal` | `PUT /events/{id}/final` | admin `cva_` | `200` `Event`, `ETag` | `If-Match` returns `412` |
| `clearFinal` | `DELETE /events/{id}/final` | admin `cva_` | `200` `Event`, `ETag` | `If-Match` returns `412` |
| `getFinalCalendar` | `GET /events/{id}/final.ics` | anonymous | `200` `text/calendar`, `ETag` | `If-None-Match` returns `304`; no final time returns `404` |
| `getWindows` | `GET /events/{id}/windows` | anonymous | `200` `Windows`, `ETag` | `minMinutes`, `minPeople`; `If-None-Match` returns `304` |
| `join` | `POST /events/{id}/participants` | anonymous | `200` `Joined` | Returns the participant token, `Cache-Control: no-store` |
| `removeParticipant` | `DELETE /events/{id}/participants/{participantId}` | admin `cva_` | `204` | No body |
| `getMe` | `GET /events/{id}/participants/me` | participant `cvp_` | `200` `Participant` | No body |
| `leave` | `DELETE /events/{id}/participants/me` | participant `cvp_` | `204` | No body |
| `saveAvailability` | `PUT /events/{id}/participants/me/availability` | participant `cvp_` | `200` `Participant` | Replaces availability as a whole |
| `setPassword` | `PUT /events/{id}/participants/me/password` | participant `cvp_` | `204` | `currentPassword` only when a password exists |
| `removePassword` | `DELETE /events/{id}/participants/me/password` | participant `cvp_` | `204` | Body `RemovePasswordRequest` |
| `getOpenApi` | `GET /openapi.json` | anonymous | `200` OpenAPI document | English, `Cache-Control: no-cache` |

Every path with `GET` also answers `HEAD`. Unsupported methods get `405 method_not_allowed` and `Allow`. An unknown path under `/api/v1` gets `404 not_found`, including `OPTIONS`.

### Why

This table is a readable index of `apps/web/openapi.json`, not a second contract. Keeping the operation ids in the same words as the server functions makes a response easy to trace back to the code that produced it. Checks in `mise run docs:check` compare the method and path pairs here with the generated document, so adding an operation without documenting it fails CI.

## 3. Contract source and generated clients

```mermaid
flowchart LR
    Zod["Zod schemas<br/>server/api/schemas.ts"]
    Operations["Hand-maintained operations<br/>server/api/openapi.ts"]
    Document["OpenAPI 3.1.1<br/>apps/web/openapi.json"]
    JsonRoute["GET /api/v1/openapi.json"]
    Reference["/{locale}/api<br/>cs / en HTML"]
    Ts["packages/sdk-ts"]
    Py["packages/sdk-python"]

    Zod --> Document
    Operations --> Document
    Document --> JsonRoute
    Document --> Reference
    Document --> Ts
    Document --> Py
```

Request objects are closed: an unknown field is an error. Response objects are open so fields can be added later. `Schedule` is a discriminated union on `mode`; responses use plain integers where the set of values may grow, with the known values described in text.

### Why

Zod schemas already validate the forms and the server input, so generating the contract from them removes a second description that could drift. Both SDKs are generated from the committed document and checked for freshness in CI ([ADR 0001](adr/0001-technology-stack.md), [ADR 0004](adr/0004-api-credentials.md)). In general, closed requests catch a client's typo at the boundary, while open responses let a server add a field without breaking an older client. A discriminated union makes an event's schedule shape explicit instead of a group of optional fields where several combinations are meaningless.

## 4. Main resource models

```mermaid
classDiagram
    class Event {
        +string id
        +string name
        +string description
        +string referenceZone
        +int firstDayOfWeek
        +Schedule schedule
        +Retention retention
        +Final final
        +Participant[] participants
    }

    class Schedule {
        +string mode
    }

    class DatesSchedule {
        +string mode
        +string[] dates
        +DatedSlot[] slots
    }

    class RangeSchedule {
        +string mode
        +string first
        +string last
        +DatedSlot[] slots
    }

    class WeekdaysSchedule {
        +string mode
        +int[] weekdays
        +WeekdaySlot[] slots
    }

    class PollSchedule {
        +string mode
        +Option[] options
        +OptionSlot[] slots
    }

    class Participant {
        +string id
        +string name
        +Slot[] availability
        +Slot[] ifNeedBe
    }

    class Slot {
    }

    class DatedSlot {
        +string start
    }

    class WeekdaySlot {
        +int weekday
        +int minute
    }

    class OptionSlot {
        +string option
    }

    class Option {
        +string id
        +string start
        +string end
    }

    class Retention {
        +string kind
    }

    class RetentionUntil {
        +string kind
        +string date
    }

    class RetentionKept {
        +string kind
    }

    class Final {
        +string kind
    }

    class FinalOpen {
        +string kind
    }

    class FinalChosen {
        +string kind
        +string start
        +string end
        +int sequence
        +Slot[] slots
    }

    class Problem {
        +string type
        +int status
        +string title
        +string code
        +FieldError[] errors
        +string retryAt
        +int losing
        +boolean clearsFinal
    }

    class FieldError {
        +string code
    }

    class PointerError {
        +string pointer
        +string code
    }

    class ParameterError {
        +string parameter
        +string code
    }

    Event *-- Schedule
    Event *-- Retention
    Event *-- Final
    Event o-- Participant
    Schedule <|-- DatesSchedule
    Schedule <|-- RangeSchedule
    Schedule <|-- WeekdaysSchedule
    Schedule <|-- PollSchedule
    PollSchedule *-- Option
    Participant *-- Slot
    Slot <|-- DatedSlot
    Slot <|-- WeekdaySlot
    Slot <|-- OptionSlot
    Retention <|-- RetentionUntil
    Retention <|-- RetentionKept
    Final <|-- FinalOpen
    Final <|-- FinalChosen
    FinalChosen *-- Slot
    Problem o-- FieldError
    FieldError <|-- PointerError
    FieldError <|-- ParameterError
```

`Event` contains no admin secret, password hash, internal UUID or database key. `CreatedEvent` returns the admin secret only at creation. `Joined` returns the participant token only at join. A poll has no `firstDayOfWeek`; `Problem` describes only the fields relevant to its kind, and `FieldError` carries either `pointer` or `parameter`.

### Why

A public resource is not a table dump. Keeping credentials out of a shared response means one accidental log or cached response cannot leak them, and returning a secret only in the one operation that issues it follows [ADR 0003](adr/0003-identifiers-and-secrets.md) and [ADR 0004](adr/0004-api-credentials.md). In general, a resource model can stay stable while the storage underneath changes, because it promises only what a client needs.

## 5. Anonymous round trip

```mermaid
sequenceDiagram
    autonumber
    actor C as API client
    participant R as Route handler
    participant H as HTTP + Zod
    participant S as Server use cases
    participant D as PostgreSQL

    C->>R: POST /events<br/>CreateEventRequest
    R->>H: readJson(schema)
    H-->>R: valid value
    R->>S: createEvent(...)
    S->>D: event transaction and admin secret hash
    D-->>S: stored event
    S-->>R: event + adminSecret
    R-->>C: 201 CreatedEvent<br/>Location, no ETag on create

    C->>R: POST /events/{id}/participants<br/>name, password or newPassword
    R->>H: readJson(joinRequestSchema)
    R->>S: join(id, name, password)
    S->>D: participant and token hash
    D-->>S: participant and token
    S-->>R: Joined
    R-->>C: 200 participant + participantToken<br/>Cache-Control: no-store

    C->>R: PUT /events/{id}/participants/me/availability<br/>Authorization: Bearer cvp_...
    R->>H: securedEndpoint + readJson
    H-->>R: token and valid body
    R->>S: saveResponse(...)
    S->>D: replace availability
    D-->>S: participant after the write
    S-->>R: Participant
    R-->>C: 200 Participant

    C->>R: GET /events/{id}/windows?minMinutes=60&minPeople=2
    R->>H: readQuery + If-None-Match
    R->>S: eventVersion + readEvent
    S->>D: event, participants, availability
    D-->>S: current view
    S-->>R: Windows + ETag
    R-->>C: 200 Windows<br/>or 304 for a matching ETag
```

Write responses are built from the change that was made, not from a later read. A successful join therefore cannot be followed by an error because the participant left in between.

### Why

The route handler is an adapter: it reads JSON, checks the shape, resolves the credential and calls a server use case. In general, keeping the use case unaware of HTTP lets the same operation serve the web forms, and a response built from the write result is consistent with what the client just submitted. Conditional reads use `ETag` and `304` so a client can recheck cheaply without downloading an unchanged event.

## 6. Conditional write and confirmation of lost availability

```mermaid
sequenceDiagram
    autonumber
    actor C as API client
    participant R as PATCH /events/{id}
    participant A as Authentication and ETag
    participant S as updateEvent
    participant D as PostgreSQL

    C->>R: Authorization: Bearer cva_...<br/>If-Match: "7"<br/>UpdateEventRequest
    R->>A: securedEndpoint + ifMatchPrecondition
    A-->>R: admin secret and precondition
    R->>S: updateEvent(id, access, change, precondition)
    S->>D: lock the event and check the version

    alt version does not match
        S-->>R: event_changed + current version
        R-->>C: 412 application/problem+json<br/>ETag: "8"
    else the write removes availability
        S-->>R: confirmation_required + losing + current version
        R-->>C: 409 application/problem+json<br/>ETag: "7"
        C->>R: same PATCH<br/>If-Match: "7"<br/>confirmedVersion: "7"
        R->>S: updateEvent(...)
        S->>D: lock, check both versions, write
        D-->>S: changed event
        S-->>R: saved event
        R-->>C: 200 Event<br/>ETag: "8"
    else the change removes no availability
        D-->>S: changed event
        S-->>R: saved event
        R-->>C: 200 Event<br/>ETag: "8"
    end
```

`If-Match` prevents overwriting a change the caller never saw. `confirmedVersion` is a separate consent to losing availability. `If-Match: *` and a missing header both mean "any current version".

### Why

A version check and a confirmation answer two different questions: whether the client is up to date, and whether the client accepts the consequences of the edit. In general, an optimistic concurrency check avoids holding a lock across a network round trip, while an explicit confirmation keeps a destructive change from being a side effect of an ordinary edit. The current version is returned with the refusal so the client can retry without another read.

## 7. Request life, errors and CORS

```mermaid
flowchart TB
    Request["Request to /api/v1"] --> Query{"Secret in the query?"}
    Query -->|yes| SecretQuery["400 secret_in_query"]
    Query -->|no| Route{"Known path and method?"}
    Route -->|no| Method["404 not_found or 405 method_not_allowed"]
    Route -->|yes| Auth{"Token required?"}
    Auth -->|yes| Bearer["Authorization: Bearer<br/>kind and hash checked"]
    Bearer -->|wrong| Unauthorized["401 unauthorized + WWW-Authenticate<br/>or 403 wrong_secret_kind"]
    Bearer -->|right| Input{"Body / query valid?"}
    Auth -->|no| Input
    Input -->|no| Invalid["400 / 413 / 415 / 422<br/>application/problem+json"]
    Input -->|yes| Domain["Server rule"]
    Domain -->|refuses| Problem["Stable problem code<br/>such as 409, 412, 429"]
    Domain -->|applies| Success["Successful response"]
    SecretQuery --> Finish["CORS + cache headers"]
    Method --> Finish
    Unauthorized --> Finish
    Invalid --> Finish
    Problem --> Finish
    Success --> Finish
    Finish --> Response["Response to the client"]
```

Problems produced by the API have `Content-Type: application/problem+json` and a `Problem` body: `type`, `status`, `title`, `code`, and where relevant `errors`, `retryAt`, `losing` or `clearsFinal`. `type` has the form `https://convenr.party/problems/<code>`.

CORS uses `Access-Control-Allow-Origin: *` without credentials. Preflight allows `Authorization`, `Content-Type`, `If-Match` and `If-None-Match`. Scripts can read `Allow`, `ETag`, `Location`, `Retry-After` and `WWW-Authenticate`. The API does not read the cookie, but a browser on the same origin may send it.

JSON bodies are UTF-8 and at most 64 KiB. On a protected endpoint, a missing or wrong token and an event that does not exist both get the same `401`, so the answer cannot reveal whether an event exists. A response to a request with `Authorization`, and a response that returns a secret, has `Cache-Control: no-store`; ordinary responses without a token have `no-cache`.

### Why

A stable problem code is part of the contract, while the title is not: a client can branch on `code`, and a human can read `title`. Keeping one body shape for every failure avoids a client having to parse error HTML from one route and JSON from another. Rejecting a secret in the query string stops it from reaching access logs and referrers ([ADR 0004](adr/0004-api-credentials.md)). In general, a size limit and a uniform refusal keep an unauthenticated endpoint from being a cheap way to make the server do unbounded work.

## 8. Status codes used by the API

| Status | Meaning |
| --- | --- |
| `200`, `201`, `204` | Success, creation, or no content |
| `304` | Matching `If-None-Match`, without a body |
| `400` | Invalid request, query, or secret in the query |
| `401` | Missing or wrong bearer token |
| `403` | Wrong kind of token, or a password problem |
| `404` | Unknown or expired event or participant, or no final time |
| `405` | Unsupported method, with `Allow` |
| `409` | Domain state conflict, such as `confirmation_required` |
| `412` | `If-Match` does not match the current version |
| `413` | Body over 64 KiB |
| `415` | Media type other than `application/json` |
| `422` | Semantically invalid schedule, slot, name or password |
| `429` | Too many password attempts |
| `500` | `internal_error`, without exposing the failure detail |

### Why

The status codes describe the class of failure and the `code` describes the specific one. In general, that lets a client retry the transient cases and stop on the permanent ones without parsing human text. The generated SDKs expose the same codes, so both languages behave the same way on an error.

## Why the contract is shaped this way

- **No account is required.** An event is addressed by a public id, and a bearer secret is issued when the event or participation is created. This keeps the API usable from a script without a sign-in flow; accounts remain a separate web feature ([ADR 0009](adr/0009-accounts-with-better-auth.md)).
- **Secrets are typed and header-borne.** `cva_` and `cvp_` make a mix-up visible to a client, a log filter and a secret scanner, and the header fits standard HTTP client libraries ([ADR 0004](adr/0004-api-credentials.md)).
- **Known values stay extensible.** Open response objects, string enums with documented values and a discriminated `Schedule` let the contract grow without breaking a client that was generated earlier.
- **The document is checked, not hand-curated.** The committed JSON, both generated SDKs and the checks in `mise run docs:check` all come from the same definitions, so a new operation cannot remain undocumented.

## Sources

- `apps/web/openapi.json`: the committed and tested contract.
- `apps/web/src/server/api/openapi.ts`: operations, responses, headers and security schemes.
- `apps/web/src/server/api/schemas.ts`: request and response schemas.
- `apps/web/src/server/api/http.ts`: guards, CORS, cache, bearer tokens, problems and methods.
- `apps/web/src/server/api/mapping.ts`: conversion between public schemas and domain types.
- `apps/web/src/app/api/v1/`: the route handlers.
- `apps/web/src/server/events.ts`, `apps/web/src/server/manage.ts`, `apps/web/src/server/participants.ts`, `apps/web/src/server/responses.ts` and `apps/web/src/server/final.ts`: the shared server rules.
- Accepted [ADRs](adr/) for the shared contract, credentials, identifiers and optional accounts.
