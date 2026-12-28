// Content collections (tenant content repo site/*). Zod schemas are the published contract
// (axle schemas/site-content.v1.json mirrors them).
import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const cta = z.object({ label: z.string(), href: z.string() });

const hero = z.object({
  eyebrow: z.string().optional(),
  title: z.string(),
  subtitle: z.string().optional(),
  primaryCta: cta.optional(),
  secondaryCta: cta.optional(),
});

// chrome: false hides the kit header, footer, title band and dev bar.
// A partial object hides only the keys set to false. hero stays an object.
const chrome = z.union([
  z.boolean(),
  z.strictObject({
    header: z.boolean().optional(),
    footer: z.boolean().optional(),
    title: z.boolean().optional(),
    devbar: z.boolean().optional(),
  }),
]);

const pages = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/pages' }),
  schema: z.object({
    title: z.string(),
    description: z.string().optional(),
    draft: z.boolean().default(false),
    navKey: z.string().optional(),
    hero: z
      .any()
      .optional()
      .superRefine((val, ctx) => {
        if (val === undefined) return;
        if (typeof val === 'boolean') {
          ctx.addIssue({
            code: 'custom',
            message:
              'hero must be an object; use chrome.title: false or chrome: false to hide the title band',
          });
          return;
        }
        const parsed = hero.safeParse(val);
        if (!parsed.success) for (const issue of parsed.error.issues) ctx.addIssue(issue);
      }),
    chrome: chrome.optional(),
    features: z
      .object({
        heading: z.string().optional(),
        subheading: z.string().optional(),
        items: z.array(
          z.object({
            icon: z.string().default('bolt'),
            title: z.string(),
            description: z.string(),
          }),
        ),
      })
      .optional(),
  }),
});

const blog = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/blog' }),
  schema: z.object({
    title: z.string(),
    description: z.string().optional(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    draft: z.boolean().default(false),
    tags: z.array(z.string()).default([]),
    author: z.string().optional(),
    heroImage: z.string().optional(),
    canonical: z.string().url().optional(),
  }),
});

const newsletter = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/newsletter' }),
  schema: z.object({
    title: z.string(),
    description: z.string().optional(),
    issueDate: z.coerce.date(),
    issueNumber: z.number().int().positive().optional(),
    draft: z.boolean().default(false),
    preheader: z.string().optional(),
  }),
});

const authors = defineCollection({
  loader: glob({ pattern: '**/*.{yaml,yml,json}', base: './src/content/authors' }),
  schema: z.object({
    name: z.string(),
    role: z.string().optional(),
    bio: z.string().optional(),
    avatar: z.string().optional(),
    links: z.array(z.object({ label: z.string(), href: z.string() })).default([]),
  }),
});

export const collections = { pages, blog, newsletter, authors };
