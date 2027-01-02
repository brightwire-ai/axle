'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';

const OPTIONS: Array<{ label: string; value: number }> = [
  { label: 'Off', value: 0 },
  { label: '30s', value: 30 },
  { label: '1m', value: 60 },
  { label: '5m', value: 300 },
];

interface AutoRefreshProps {
  updatedAt?: string;
  defaultIntervalSecs?: number;
  /** Timer passes true; the manual button passes false. The caller updates rendered data. */
  onRefresh: (background: boolean) => void | Promise<void>;
}

export function AutoRefresh({ updatedAt, defaultIntervalSecs = 0, onRefresh }: AutoRefreshProps) {
  const [interval, setIntervalSecs] = useState(defaultIntervalSecs);
  const [refreshing, setRefreshing] = useState(false);
  const [lastTick, setLastTick] = useState<Date | null>(null);

  useEffect(() => {
    if (interval <= 0) return;
    const id = setInterval(() => {
      setRefreshing(true);
      void Promise.resolve()
        .then(() => onRefresh(true))
        .catch(() => undefined)
        .finally(() => {
          setLastTick(new Date());
          setTimeout(() => setRefreshing(false), 600);
        });
    }, interval * 1000);
    return () => clearInterval(id);
  }, [interval, onRefresh]);

  const fetchedTime = updatedAt ? new Date(updatedAt) : lastTick;

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="flex items-center gap-2 text-xs text-brand-muted">
        <span
          className={cn(
            'h-2 w-2 rounded-full',
            interval > 0 ? 'bg-[#3a8a4f] animate-pulse' : 'bg-brand-surface-mid',
          )}
        />
        <span>
          {fetchedTime ? (
            <>
              Last updated{' '}
              <time className="font-mono text-brand-ink">
                {fetchedTime.toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </time>
            </>
          ) : (
            'Awaiting data'
          )}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-brand-muted">
          Auto refresh
        </span>
        <Select value={String(interval)} onValueChange={(v) => setIntervalSecs(Number(v))}>
          <SelectTrigger className="h-9 w-24 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {OPTIONS.map((o) => (
              <SelectItem key={o.value} value={String(o.value)}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setRefreshing(true);
            void Promise.resolve()
              .then(() => onRefresh(false))
              .catch(() => undefined)
              .finally(() => {
                setLastTick(new Date());
                setTimeout(() => setRefreshing(false), 600);
              });
          }}
        >
          <span className={cn('material-symbol text-base', refreshing && 'animate-spin')}>
            refresh
          </span>
          Refresh
        </Button>
      </div>
    </div>
  );
}
