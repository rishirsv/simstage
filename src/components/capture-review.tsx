import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ui/button.js";

export function Review({ title, close, children }: { title: string; close?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); close?.(); }}
    className="m-auto max-h-[90dvh] w-[min(410px,92vw)] overflow-auto rounded-xl bg-background p-4 text-foreground shadow-lg backdrop:bg-black/30">
    <div className="flex min-w-0 flex-col gap-3">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </div>
  </dialog>;
}

/** Compare in place at the same size even when the panel is only a few hundred pixels wide. */
export function FramePair({ before, after }: { before: string; after: string }) {
  const [active, setActive] = useState<"Before" | "After">();
  const labels = ["Before", "After"] as const;
  const close = () => setActive(undefined);
  return <>
    <div className="grid grid-cols-2 gap-2">
      {labels.map(label => <button key={label} className="min-w-0 rounded-lg text-xs text-muted-foreground hover:text-foreground" onClick={() => setActive(label)}>
        <img src={label === "Before" ? before : after} alt={label} className="mb-1 h-28 w-full rounded-lg bg-muted object-contain" />
        <span aria-hidden="true">{label}</span>
      </button>)}
    </div>
    {active && <Review title="Compare screens" close={close}>
      <img className="max-h-[65dvh] w-full rounded-md object-contain" src={active === "Before" ? before : after} alt={active + " screen"} />
      <div className="flex flex-wrap gap-1">
        {labels.map(label => <Button size="sm" variant={active === label ? "secondary" : "ghost"} key={label} aria-pressed={active === label} onClick={() => setActive(label)}>{label}</Button>)}
        <Button size="sm" variant="ghost" className="ms-auto" onClick={close}>Close</Button>
      </div>
    </Review>}
  </>;
}
