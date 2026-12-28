# site-forms (spoke website form receiver)

Hub-side receiver for spoke website contact forms. Spoke sites are static
Astro builds, so the page posts JSON to a URL baked in at build time:

```
POST https://forms.<domain>/v1/<slug>/<formId>
```

This service checks the tenant and the form, enforces that form's origin
allowlist, validates the body, rate-limits on the client address, writes the
submission through a store interface, then notifies through a mail interface
when the form has a mailbox. It does not call Graph, Twenty, or Planka.
Those clients arrive with the store and mail implementations.

Single replica. Stateless except for the in-memory rate counters. Nothing is
written to disk (works with `readOnlyRootFilesystem`).

## Response contract

| Status | Meaning |
| --- | --- |
| 200 `{ok:true,id}` | stored, or a honeypot discard with a synthetic id |
| 400 `{error:"invalid"}` / `{error:"invalid email"}` | body failed validation |
| 403 `{error:"origin"}` | `Origin` missing or not on this form's list; no CORS allow header |
| 404 `{error:"not found"}` | slug fails `^[a-z][a-z0-9-]{1,22}$`, unknown slug, unknown form, or `enabled: false` |
| 413 `{error:"too large"}` | body over 8 KiB |
| 415 `{error:"unsupported media type"}` | not `application/json` |
| 429 `{error:"rate limited"}` | per-client or per-form cap; nothing stored |
| 503 `{error:"store"}` / `{error:"config"}` | store failed (mail is not called), or the config file could not be read |

`OPTIONS` on the same path returns 204 when the origin is listed, and the same
404 or 403 otherwise.

## CORS

Applied on `OPTIONS` and `POST` only when `Origin` is an exact string in that
form's allowlist:

- `Access-Control-Allow-Origin` is the request origin
- `Access-Control-Allow-Methods: POST, OPTIONS`
- `Access-Control-Allow-Headers: content-type`
- `Vary: Origin`
- `Access-Control-Max-Age: 600`
- `Access-Control-Allow-Credentials` is not set

A missing or unlisted origin is 403 with no `Access-Control-Allow-Origin`.

## Client address

The per-client rate bucket is not the first `X-Forwarded-For` entry. A client
can prepend any value there. An earlier change recorded that mistake and landed no
receiver code; it is evidence only.

| Socket peer | Header | Bucket |
| --- | --- | --- |
| Inside the configured trusted edge CIDRs | two or more well-formed `X-Forwarded-For` entries | the second-to-last entry |
| Inside the trusted CIDRs | one entry, a malformed entry, or no header | the socket peer |
| Outside the trusted CIDRs | any `X-Forwarded-For`, `X-Real-IP`, or `Forwarded` | the socket peer; the headers are ignored and the request is not rejected |
| Trusted CIDR list empty | any forwarded header | the socket peer; no header is trusted |

Rotating a spoofed first entry does not change the bucket. `X-Real-IP` and
`Forwarded` are never read.

## Rate, honeypot, validation

In-memory sliding hour, cleared on restart (same limitation as mail-inbound).
Default 5 POSTs per hour per client address per form, and 30 per hour per
form. The 6th and the 31st are 429 and do not call the store. `0` disables
that cap.

`company_website`, when present and non-empty, returns 200 `{ok:true,id}`
with a synthetic id. Store and mail are not called.

`Content-Type: application/json` only, body at most 8 KiB. `name` ≤ 200,
`email` ≤ 254, `phone` ≤ 40, `message` ≤ 4000, at most 8 keys. Unknown keys
are dropped. `name`, `email`, and `message` are required. Email is one `@`
with no spaces. Phone, when present, is digits plus `+-.()` and spaces.
Control characters are stripped. The stored value is text.

## Store and mail

```ts
store.put({ id, tenant, form, receivedAt, store, name, email, message, phone? })
mailer.send({ id, tenant, form, mailbox, replyTo, name, email, message, phone? })
```

Order is validate, rate-limit, store, then mail. Store failure is 503 and
sends nothing. Mail failure still returns 200 after a successful store; the
audit line says `mail: "failed"`. A form with no mailbox (the dev form
`<id>-dev`) stores and reports `mail: "skipped"` without calling mail. The
process boots with interfaces that fail closed until a deployment wires them.

## Configuration

`SITE_FORMS_CONFIG_FILE` is a JSON document, re-read on each request for the
tenant list:

```json
{
  "trustedCidrs": ["130.211.0.0/22", "35.191.0.0/16"],
  "tenants": [
    {
      "slug": "alpha",
      "enabled": true,
      "forms": [
        { "id": "contact", "origins": ["https://www.example.test"], "mailbox": "inbox@example.test", "store": "twenty" },
        { "id": "contact-dev", "origins": ["https://site-dev.alpha.example.test"], "store": "bucket" }
      ]
    }
  ]
}
```

`enabled: false` is 404 on the next request. `<id>-dev` is its own form: its
own origin list, and no mailbox so mail is skipped.

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `8080` | |
| `SITE_FORMS_CONFIG_FILE` | (empty) | empty catalog when unset; every slug is 404 |
| `SITE_FORMS_TRUSTED_CIDRS` | the file's list, else empty | CSV; empty means no header is trusted |
| `SITE_FORMS_MAX_PER_CLIENT_HOUR` | `5` | `0` disables |
| `SITE_FORMS_MAX_PER_FORM_HOUR` | `30` | `0` disables |
| `SITE_FORMS_MAX_BODY_BYTES` | `8192` | |

The chart is expected to set the Google front-end ranges `130.211.0.0/22` and
`35.191.0.0/16`, the same ranges the spoke gateway trusts. The process default
is an empty list so a missing config does not trust a client-supplied header.

## Audit

One JSON line per `/v1` request on stdout, after the route is recognized:

```json
{"type":"site.form","ts":"...","tenant":"alpha","form":"contact","decision":"accepted|rejected|unauthorized",
 "reason":"...","originHost":"www.example.test","bytes":120,"stored":true,"mail":"sent|failed|skipped","id":"<32 hex>"}
```

`originHost` is the host only. The line has no name, email, phone, message,
mailbox, or subject. Boot logs slug and form id, not the mailbox.

## Build

```bash
npm ci && npm run build && npm test
```

`npm test` runs `node --test` on the compiled tests. The image build is
`services/site-forms/build.yaml` (`image: site-forms`).
