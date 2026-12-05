const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s

/** Title, description and Open Graph tags. Values are plain text; the head renderer escapes them. */
export function pageMeta(title: string, description: string) {
  const d = clip(description, 200)
  return [
    { title },
    { name: 'description', content: d },
    { property: 'og:title', content: title },
    { property: 'og:description', content: d },
  ]
}
