import rss from '@astrojs/rss';
import { publishedPosts } from './blog';
import { site } from './site';

export async function feed(siteUrl: URL | undefined) {
  const posts = await publishedPosts();
  return rss({
    title: `${site.title} ${site.blog.title}`,
    description: site.blog.description || site.description || site.title,
    site: siteUrl ?? 'https://site.example.invalid',
    items: posts.map((p) => ({
      title: p.data.title,
      pubDate: p.data.pubDate,
      description: p.data.description,
      link: `/blog/${p.id}/`,
      categories: p.data.tags,
    })),
    customData: '<language>en</language>',
  });
}
