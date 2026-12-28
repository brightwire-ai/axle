export default function Loading() {
  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-3">
          <div className="h-3 w-32 rounded-full bg-brand-surface-mid" />
          <div className="h-9 w-80 rounded-2xl bg-brand-surface-mid" />
          <div className="h-3 w-96 rounded-full bg-brand-surface-mid" />
        </div>
        <div className="h-9 w-48 rounded-full bg-brand-surface-mid" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            key={i}
            className="h-32 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low pulse-soft"
          />
        ))}
      </div>
      <div className="h-96 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low pulse-soft" />
    </div>
  );
}
