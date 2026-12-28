---
name: Deployment issue
about: Product defect from a customer hub install or upgrade. Redact tokens, secrets, and tenant data before submitting.
title: "[deployment] "
labels: ""
assignees: ""
---

> The **Deploy support** form (`.github/ISSUE_TEMPLATE/deploy-support.yml`) is the current way to file this. This template stays so older links keep working.

> **Redact before you submit.** Anyone who can read `brightwire-ai/axle` can read this issue. Remove bearer tokens (anything starting `eyJ` or `Bearer `), client secrets, private keys, certificates, kubeconfig credentials, connection strings, and `Authorization` headers. Record JWT claim names (`iss`, `aud`, `azp` or `appid`, `tid`, `oid` or `sub`, `roles` or `groups`, `exp`) and never the token or its signature. If a command printed a secret, replace the value with `[redacted]`. Leave tenant content out: messages, documents, prompts, mail, and customer records.

A configuration fix belongs in the customer's fleet repository as a pull request. Argo CD applies the merge. File this issue when the documented install was followed and the product still failed.

## Symptoms

What failed, the HTTP status and error string, and when it started.

## Environment and versions

Cloud, release, chart pin, and image tags. No secret values.

## Token claims

The claim names listed above. Never the token.

## Commands and redacted output

Each command and the output after redaction.

## Expected versus actual

What the runbook says should happen, and what happened.

## Already tried

What was checked or changed, including any fleet pull request, and the result.

## What changed for users

One to three plain sentences about the behavior change, or `none`. State the problem and the behavior only. Leave out customer names, deployment names, and internal identifiers. Required when the change alters behavior, setup, or docs an operator or end user sees.

none
