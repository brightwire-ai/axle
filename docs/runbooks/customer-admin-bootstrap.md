# Customer admin: first Azure and Entra setup

For the customer's Global Administrator. Usually this is one paste into Azure Cloud Shell, which takes about five
minutes ([One-command bootstrap in Cloud Shell](#one-command-bootstrap-in-cloud-shell)). If Cloud Shell is not
available, the same result takes about 20 minutes of portal clicks
([Manual fallback](#manual-fallback-the-portal-click-through)). Either way, the Axle operator then does the rest of
the install as an app identity ([Azure hub install](azure-hub-install.md) step 1 explains why it is an app, not a
person). The operator's part is [Operator: key pair, paste line, check](#operator-key-pair-paste-line-check).

Why a paste and not the operator's own `az login`: Entra security defaults block device code sign-in, and a
browser `az login` from the operator's machine was refused with error 530035 in the first customer install
(2026-10-26). A tenant without Entra ID P1 cannot add a Conditional Access exception. Your portal session has
already passed MFA, and Cloud Shell runs `az` and Microsoft Graph calls as you, so nothing else has to sign in.

Your operator gives you these values. The examples are for illustration only.

| Value | What it is | Tenant D | Tenant A |
|---|---|---|---|
| `<slug>` | short customer name | `ec` | `tenant-a` |
| Subscription name | `<slug>-axle` | `tenant-d-axle` | `tenant-a-axle` |
| App name | `<slug>-axle-terraform` | `tenant-d-axle-terraform` | `tenant-a-axle-terraform` |
| Certificate file | `<slug>-axle-terraform.cer` | `tenant-d-axle-terraform.cer` | (rehearsal used another method) |
| Certificate thumbprint | so you can check the file | `EB2A92153E82DE567D789B6ED36D90485C316048` | — |

## One-command bootstrap in Cloud Shell

Your operator sends you one long line, by e-mail or chat. It holds the setup script and the operator's public
certificate. It holds no secret, and the private key never leaves the operator's machine.

### Open Cloud Shell

1. Go to portal.azure.com and sign in with your Global Administrator account.
2. Select the **Cloud Shell** icon (`>_`) in the top bar.
3. The first time, choose **Bash**. If a PowerShell prompt opens instead, select **Switch to Bash** in the
   toolbar.
4. In **Getting started**, select **No storage account required**, pick any subscription in the dropdown and
   select **Apply**. This is an ephemeral session: its files are deleted when you close it, and the script keeps
   nothing on disk.

Cloud Shell needs a subscription in this dropdown, and that subscription needs the `Microsoft.CloudShell`
resource provider registered ([Cloud Shell ephemeral sessions](https://learn.microsoft.com/en-us/azure/cloud-shell/get-started/ephemeral),
read 2026-10-26). If the tenant has no subscription at all yet, create `<slug>-axle` first
([Manual fallback](#manual-fallback-the-portal-click-through) step 1, then come back). The script finds it by name.

### Paste

Paste the whole line at the prompt and press Enter. The script first prints what it is about to do: tenant,
your account, the subscription and app names, the certificate thumbprint (compare it with the one your operator
told you), the directory roles, the Owner assignment and the budget. Answer `y` to continue.

To look without changing anything first, ask your operator for the check line (the same line rendered with `--check`). It reports
the same steps, with `would` where something would change.

### What it does

Every step reads first and changes only what is missing, so the same paste can run again after an interruption.

| Step | Result |
|---|---|
| Subscription | finds an Enabled subscription named `<slug>-axle`; if there is none and your operator put your billing ids in the line, creates it on your Microsoft Customer Agreement invoice section; otherwise it says `todo` and you use the portal step |
| App registration | `<slug>-axle-terraform`, single tenant, no client secret |
| Certificate | the operator's public certificate on that app (your other credentials on it are kept) |
| Service principal | the app's enterprise application |
| Directory roles | Application Administrator and Groups Administrator by default. Privileged Role Administrator only when the paste includes `--legacy-terraform-consent` (or `AXLE_LEGACY_TERRAFORM_CONSENT`), which is only for `entra_admin_consent_enabled = true`. Why each: `terraform/azure/modules/entra/README.md`, section "Entra roles of the Terraform identity" |
| Owner | on the subscription, with the portal's recommended condition: the app may assign every role except Owner, User Access Administrator and Role Based Access Control Administrator. An existing Owner without the condition gets it added |
| Budget | `<slug>-axle-monthly`, alerts at 80% and 100% of actual and 100% of forecast spend, when your operator set an amount |
| Resource providers | the ones the install uses, so its first run does not wait for them |

A new app or service principal takes a minute or two to reach every Entra and Azure server. The script prints
`waiting for Entra/Azure replication` and retries by itself, for up to ten minutes. Any other error stops it with
the message from Azure.

To create the subscription with the script you need billing owner or contributor on the invoice section
(Microsoft also accepts owner or contributor on the billing profile or account, or Azure subscription creator on
the invoice section). An Enterprise Agreement or a Cloud Solution Provider subscription is not this path: create
it the usual way and name it `<slug>-axle`.

### What it prints and what you send back

Each step prints one line: `ok` (already right), `done` (changed now), `todo` (still to do, with the reason) or,
in a check run, `would`. The last lines look like this:

```text
----- send this line to your operator (ids only, no secrets) -----
{"axleBootstrap":"axle 1a2b3c4d5e6f","slug":"acme","complete":true,"tenantId":"…","subscriptionName":"acme-axle","subscriptionId":"…","appName":"acme-axle-terraform","appId":"…","appObjectId":"…","servicePrincipalObjectId":"…","certThumbprint":"…","region":"eastus2","budget":"acme-axle-monthly","githubOrg":"Acme-Corp"}
------------------------------------------------------------------
```

Send that one line to your operator. It holds ids only. If `complete` is `false`, fix what the `todo` lines say
(usually: create the subscription in the portal) and paste the same line again.

Never send passwords, MFA codes, or anything labelled "secret" or "key". If the script says the certificate input
contains a PRIVATE KEY, stop and tell your operator: they sent the wrong file.

## Operator: key pair, paste line, check

All on the operator's machine, in the axle checkout.

1. Make the customer's key pair and render the paste line. `--new-key` writes
   `~/.azure-<slug>/sp/<slug>-axle-terraform.pem` (key and certificate, for `az login`), `.pfx` (Terraform) and
   `.cer` (public), mode 600, and refuses to overwrite an existing key. For a customer that already has a key,
   give the certificate file instead of `--new-key` (`make-paste.sh <slug> <cert.pem> …`). Only the certificate goes
   into the line, even from a combined key and certificate PEM.

   ```bash
   tools/customer/make-paste.sh --new-key <slug> --region eastus2 --budget-amount <amount> \
     --budget-email <customer it>,<operator> --github-org <org> -o ~/.azure-<slug>/sp/paste.txt
   ```

   Add `--billing-scope /providers/Microsoft.Billing/billingAccounts/<a>/billingProfiles/<p>/invoiceSections/<i>`
   (or `--billing-account`, `--billing-profile`, `--invoice-section`) when the customer gave you their invoice
   section, so the paste creates the subscription. Add `--legacy-terraform-consent` only when the fleet sets
   `entra_admin_consent_enabled = true`. The command prints the line's length, the axle commit of the
   embedded script and the certificate thumbprint. Tell the admin the thumbprint through a second channel.
2. Send `paste.txt` to the admin. It is public material.
3. When the summary line comes back, sign in as the app and wait for replication:

   ```bash
   tools/customer/verify-sp.sh <slug> summary.json
   ```

   It signs in with the certificate into `~/.azure-<slug>` (`AZURE_CONFIG_DIR`), retries until the identity can
   read the subscription and holds its directory roles (up to 15 minutes), and sets the subscription as the
   default. By default that is Application Administrator and Groups Administrator. When the paste used
   `--legacy-terraform-consent`, set `AXLE_LEGACY_TERRAFORM_CONSENT=1` so the check also requires Privileged
   Role Administrator. Then continue with [Azure hub install](azure-hub-install.md) section 3.1.
4. Carry two values from the summary into Terraform. When the paste made the budget, set `budget_amount = null`, so
   the subscription does not get a second one (EC got two). Put `servicePrincipalObjectId` into `cluster_readers` so
   the seat can read the cluster from day 0 ([Azure hub install](azure-hub-install.md) section 3.7). Then run the
   preflight checklist at the top of that page.

The script itself is `tools/customer/bootstrap.sh`; `--help` lists every flag. Its tests run a stub tenant:
`python3 -m unittest discover -s tools/customer/tests -v`. A read-only rehearsal against a real tenant:
`AZURE_CONFIG_DIR=~/.azure-<slug> bash -c "$(cat paste.txt)"` with ` --check` added, as any signed-in reader of that
tenant.

## Manual fallback: the portal click-through

Use this when Cloud Shell cannot start, or when your organization does not allow pasted scripts. It does the same
as the paste, by hand. Portal labels were read in October 2026. If a menu has moved, search for the blade name.

### 1. Create the Azure subscription

1. Go to portal.azure.com, sign in with your admin account and open **Subscriptions**. Select **+ Add**.
2. **Billing account**, **Billing profile**, **Invoice section**: choose your organization's own. Never use a
   vendor's billing account.
3. **Subscription name**: `<slug>-axle`. **Plan**: Microsoft Azure Plan.
4. Select **Review + create**, then **Create**. Wait for the subscription to appear in **Subscriptions**.
5. Open it and copy the **Subscription ID** from Overview.

Without a billing account, the Add page asks for a payment method instead. Enter your organization's card
there.

### 2. Register the app

1. Go to entra.microsoft.com and open **Entra ID** > **App registrations**. Select **+ New registration**.
2. **Name**: `<slug>-axle-terraform`.
3. **Supported account types**: Accounts in this organizational directory only (single tenant).
4. **Redirect URI**: leave it empty. Select **Register**.
5. On the app's **Overview**, copy the **Application (client) ID**.

### 3. Upload the certificate

Your operator sends you `<slug>-axle-terraform.cer` by email or chat. It is a public certificate, so it is safe
to send that way. The private key stays on the operator's machine, and nobody asks you for it.

1. In the same app, open **Certificates & secrets** > **Certificates** > **Upload certificate**.
2. Choose the `.cer` file. Add a description such as `operator workstation`. Select **Add**.
3. Compare the **Thumbprint** in the list with the one in the table above. If they differ, delete the
   certificate and call your operator.

Do not create a client secret. This app never uses one.

### 4. Give the app its directory roles

Registering the app also created its service principal (its "enterprise application"). That is why the app now
shows up in role searches. Repeat these steps for **Application Administrator** and **Groups Administrator**.
Add **Privileged Role Administrator** only when your operator says the install keeps the legacy Terraform
consent path (`entra_admin_consent_enabled = true`):

1. Open **Entra ID** > **Roles & admins** > **Roles & admins** and select the role.
2. Select **+ Add assignments**. Search for `<slug>-axle-terraform`, tick it and select **Add**. Choose Active
   if you are asked.

If Privileged Role Administrator is already assigned and the fleet does not use that legacy path, it can be
removed after confirming with your operator. The paste never removes an existing assignment.

Why each role is needed: `terraform/azure/modules/entra/README.md`, section "Entra roles of the Terraform
identity".

### 5. Make the app Owner of the subscription

1. In portal.azure.com, open **Subscriptions** > `<slug>-axle` > **Access control (IAM)**.
2. Select **+ Add** > **Add role assignment** > **Privileged administrator roles** > **Owner** > **Next**.
3. **Assign access to**: User, group, or service principal. Select **+ Select members**, search for
   `<slug>-axle-terraform`, select it, then **Select**.
4. On **Conditions**, keep **Allow user to assign all roles except privileged administrator roles Owner, UAA,
   RBAC (Recommended)**. The install grants only data and resource roles to its own workload identities. Select
   **Review + assign**.

The budget and the resource providers are optional here: the install registers the providers itself, and your
operator can add the budget later.

### 6. What you send back

- **Send**: the Subscription ID (step 1) and the Application (client) ID (step 2). Neither one is a secret.
- **Never send**: passwords, MFA codes, or anything labelled "secret" or "key". No client secret exists for this
  app.

## Later steps (your operator tells you when)

On a new subscription Microsoft limits a few things (vCPU quota, model quota, some VM sizes, some first model
deployments). None of them needs a support ticket or a support plan, so do not buy one. Your operator handles each
one, sometimes with one Cloud Shell command from you:
[Azure hub install](azure-hub-install.md#microsoft-side-limits-on-a-new-subscription), "Microsoft-side limits on a
new subscription". The full list of person steps, in order, is [Azure hub install](azure-hub-install.md) section 2.

- **GitHub organization** (on the first day, because the install names it): create the organization at github.com >
  your picture > Settings > Organizations > New organization, on the **Team** plan, and send its login to your
  operator. Then go to Settings > Authentication security > **Require two-factor authentication**. Then let Actions
  open pull requests (release updates arrive as pull requests). Run this from any `gh` signed in as an owner, for
  example in Cloud Shell:

  ```bash
  gh api -X PUT orgs/<org>/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
  ```

- **VM family quota** (before the install, when the operator says the subscription is new). A new subscription
  allows 10 vCPU per VM family in a region. The standard install uses 12 vCPU of one family (three 4-vCPU nodes),
  and Azure's quota API cannot raise a family (`QuotaNotAvailableForResource`). In the portal: Subscriptions →
  your subscription → Usage + quotas → the family the operator names (for the standard sizes, Standard EAsv5 Family
  vCPUs) → Request increase, to 12. The operator can instead split the third node into a second family; they say
  which, and then this request is not needed. Do not buy a support plan for it.
- **Model quota and abuse monitoring** (on the first day, in parallel: Microsoft can take days, and the install does
  not wait). Request Data Zone Standard tokens per minute for each model on the operator's list with Microsoft's form
  <https://aka.ms/oai/stuquotarequest>. The portal's quota page cannot raise these on a new subscription. Then submit
  Microsoft's modified abuse monitoring form, linked from the Azure OpenAI "abuse monitoring" page on Microsoft Learn,
  with the subscription id and the Foundry resource name your operator sends.
- **DNS**: add the four NS records your operator sends for the `axle` subdomain at your DNS host.
- **First model deployments**: on a new subscription, Azure's fraud protection can refuse model deployments that
  the operator's app identity requests (error `715-123420`, "unusual activity"), while the same deployment
  succeeds from your own signed-in session. If your operator reports that error, they send you one Cloud Shell
  (Bash) command per refused deployment, for example
  `az cognitiveservices account deployment create -g <resource group> -n <Foundry resource> --deployment-name text-embedding-3-large --model-format OpenAI --model-name text-embedding-3-large --model-version 1 --sku-name Standard --sku-capacity 350`.
  Run it exactly as sent and tell your operator when it says `Succeeded`. The operator then adopts the deployment
  into the install (it is not created twice).
- **GitHub Apps** (an organization owner, about ten minutes): your operator sends an `https://` link. For each of the
  two Apps, click its button, then **Create GitHub App**, then **Install**, choose **Only select repositories** and
  pick the fleet repository only. GitHub preselects **All repositories**. Change that, because the second App can
  write to every repository it is installed on.
- **Consent** (only the links or the command list your operator sends): for a link, open it and select
  **Accept**. The browser then shows Microsoft's page and the address contains `admin_consent=True`. That
  means the consent was recorded. For a command list, review each line and run only the ones you accept.
  Do not click "Grant admin consent" for the whole app unless your operator says that one app has no
  mailbox role. Your operator checks the result.
- **Claude models**: these need your organization's written acceptance first, because Anthropic acts as a
  processor under its own terms. After that, accept the Marketplace offer on the subscription.
- **Microsoft 365**, after the install:
  - Teams: download the hub package from hub Pulse > Admin > Integrations > Microsoft Teams, upload it to Cloud
    Shell (PowerShell; Manage files > Upload), and publish it with
    `Connect-MicrosoftTeams; New-TeamsApp -DistributionMethod organization -Path ./hub-teams.zip`. Install it in
    the team that holds the ops and alerts channels and send your operator the team and channel ids
    ([Azure hub install](azure-hub-install.md) step 3).
  - The consent script, only when your operator says it has work to do (a forms mailbox, SharePoint site grants or
    meeting transcripts): [Azure hub install](azure-hub-install.md) step 5.
- **The first conversation**: once the hub is up, a hub admin signs in to Axle MCP with their own account and runs
  one acceptance turn ([Azure hub install](azure-hub-install.md) section 5.5). This check needs a person by design.
