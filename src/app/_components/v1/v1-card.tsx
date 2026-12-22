import type { ReactNode } from "react";

export function Card({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="surface-card border-round p-4 flex flex-column gap-3" aria-label={title}>
      <div className="flex justify-content-between align-items-center gap-3">
        <h2 className="text-xl m-0">{title}</h2>{action}
      </div>
      {children}
    </section>
  );
}
