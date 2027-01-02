# New website seed

Copy `site.yaml` and `redirects.yaml` into the new tenant content repository’s `site/` directory. Replace the title with the tenant’s name and set its description before merging. Configure the repository CI as described in the [site module runbook](../../runbooks/site-module.md).

Leave `site/pages/home.mdx`, `home.md`, and `index.astro` absent. The shared builder supplies the full-bleed dawn landscape with centered “coming soon”, and bundles the image so no upload is needed. Production shows the same design as a noindex placeholder before its first approved release.

MDX pages are content without code: use Markdown, and put components in reviewed `.astro` overrides.

Do not seed demo posts, newsletter issues, or another tenant’s branding. When a custom homepage is ready, author one of the homepage files, verify dev, and obtain approval for that merge SHA before production publishing.
