import { getCollection } from 'astro:content';
import { isPublished, slugify } from './site';

export async function publishedPosts() {
  const posts = await getCollection('blog', ({ data }) => isPublished(data));
  return posts.sort((a, b) => b.data.pubDate.getTime() - a.data.pubDate.getTime());
}
export async function authorNames(): Promise<Record<string, string>> {
  const authors = await getCollection('authors');
  return Object.fromEntries(authors.map((a) => [a.id, a.data.name]));
}
export function tagsOf(posts: { data: { tags: string[] } }[]): string[] {
  return [...new Set(posts.flatMap((p) => p.data.tags.map(slugify)))].sort();
}
