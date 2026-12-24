"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { catalog, groupByCategory, searchCatalog } from "@/visuals/catalog";
import { StatusBadge } from "@/visuals/framework/StatusBadge";
import { usePerfGate } from "@/lib/perfReady";

// Every catalog entry as a card grid, grouped by category, with search (#338). Self-contained, so the /v page and a
// future home page can both render it.
export function VisualsIndex({ heading = "Visuals" }: { heading?: string | null }) {
  usePerfGate("visuals-index", true, { page: true });
  const [query, setQuery] = useState("");
  const groups = useMemo(() => groupByCategory(searchCatalog(query)), [query]);

  return (
    <div>
      <div className="mb-4 mt-2 flex flex-wrap items-center gap-3">
        {heading && <h1 className="text-lg font-semibold">{heading}</h1>}
        <label className="flex w-full max-w-[360px] items-center gap-2 rounded-md border px-2.5 py-1.5 text-muted-foreground">
          <Search className="h-4 w-4 shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Filter ${catalog.length} visuals`}
            aria-label="Filter visuals"
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none"
          />
        </label>
      </div>
      {groups.length === 0 && <p className="py-6 text-muted-foreground">No visual matches “{query.trim()}”.</p>}
      {groups.map((g) => (
        <section key={g.id} aria-labelledby={`vcat-${g.id}`}>
          <h2 id={`vcat-${g.id}`} className="mb-2 mt-5 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {g.label}
          </h2>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-2.5">
            {g.entries.map((e) => {
              const Icon = e.icon;
              return (
                <Link
                  key={e.id}
                  href={e.href}
                  className={`flex flex-col gap-2 rounded-lg border p-3 hover:bg-muted ${e.status === "lab" ? "border-dashed" : ""}`}
                >
                  <div className="flex items-center gap-2 font-medium">
                    <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
                    {e.title} <StatusBadge status={e.status} interactive={false} />
                  </div>
                  <div className="text-xs leading-relaxed text-muted-foreground">{e.description}</div>
                </Link>
              );
            })}
          </div>
        </section>
      ))}
      <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-3 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <StatusBadge status="lab" interactive={false} /> early, not yet verified
        </span>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1.5">
          <StatusBadge status="beta" interactive={false} /> verified, still changing
        </span>
      </div>
    </div>
  );
}
