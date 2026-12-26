"use client";
import { useEffect } from "react";

// The list's keyboard shortcuts: J/K move between cards, S saves, X skips, U undoes. They press the page's own
// buttons (the form marked data-key), so a key can do nothing the page does not show, and without JavaScript
// every action still has its button. Enter opens the focused title, which is a link.

const cards = () => [...document.querySelectorAll<HTMLElement>("article.job-card")];
const titleOf = (card: Element) => card.querySelector<HTMLElement>("h3 a");

function move(step: 1 | -1) {
  const all = cards(), at = all.findIndex((c) => c.contains(document.activeElement));
  const card = all[at === -1 ? (step === 1 ? 0 : all.length - 1) : at + step];
  if (!card) return;
  titleOf(card)?.focus({ preventScroll: true });
  card.scrollIntoView({ block: "center" });
}

function press(key: string) {
  const selector = `form[data-key="${key}"]`;
  // A card's action needs a card chosen first; a detail page has one of each. Undo belongs to the page.
  const scope = key === "u" || !cards().length ? document : document.activeElement?.closest("article.job-card");
  scope?.querySelector<HTMLFormElement>(selector)?.requestSubmit();
}

export function Shortcuts() {
  useEffect(() => {
    let sent = false; // a held or repeated key must not post twice while the page is leaving
    const target = location.hash.startsWith("#listing-") ? document.getElementById(location.hash.slice(1)) : null;
    // The anchor may be a similar posting folded inside a card: its card is the one to act on.
    const card = target?.closest("article.job-card");
    if (card) titleOf(card)?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.isComposing) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select")) return;
      const key = e.key.toLowerCase();
      if (key === "j") move(1);
      else if (key === "k") move(-1);
      else if (key === "s" || key === "x" || key === "u") { if (!sent) press(key); }
      else return;
      e.preventDefault();
    };
    const onSubmit = () => { sent = true; };
    const onShow = () => { sent = false; }; // back from the browser's page cache
    document.addEventListener("keydown", onKey);
    document.addEventListener("submit", onSubmit);
    window.addEventListener("pageshow", onShow);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("submit", onSubmit);
      window.removeEventListener("pageshow", onShow);
    };
  }, []);
  return null;
}
