'use client';

import React, { useEffect, useState } from 'react';
import { Laptop, Moon, Sun } from 'lucide-react';

export type ThemePref = 'light' | 'dark' | 'system';

function applyTheme(pref: ThemePref) {
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

export function useTheme() {
  const [pref, setPref] = useState<ThemePref>('light');
  useEffect(() => {
    let saved: ThemePref = 'light';
    try {
      const stored = localStorage.getItem('rx-theme');
      if (stored === 'dark' || stored === 'system') {
        saved = stored;
      } else {
        saved = 'light';
        localStorage.setItem('rx-theme', 'light');
      }
    } catch {}
    setPref(saved);
    applyTheme(saved);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      let cur: ThemePref = 'light';
      try {
        cur = (localStorage.getItem('rx-theme') as ThemePref) || 'light';
      } catch {}
      if (cur === 'system') applyTheme('system');
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const set = (p: ThemePref) => {
    setPref(p);
    try {
      localStorage.setItem('rx-theme', p);
    } catch {}
    applyTheme(p);
  };
  return { pref, set };
}

export function ThemeToggle({ pref, onChange, className }: { pref: ThemePref; onChange: (p: ThemePref) => void; className?: string }) {
  const next: Record<ThemePref, ThemePref> = { light: 'dark', dark: 'system', system: 'light' };
  const Icon = pref === 'light' ? Sun : pref === 'dark' ? Moon : Laptop;
  return (
    <button
      onClick={() => onChange(next[pref])}
      title={`Theme: ${pref} (click to change)`}
      aria-label={`Theme: ${pref}`}
      className={className ?? 'rounded-xl p-2 text-[#3d4a42] transition hover:bg-[#eeebe0]'}
    >
      <Icon className="h-4.5 w-4.5" />
    </button>
  );
}
