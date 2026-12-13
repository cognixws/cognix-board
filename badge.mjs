// The count the sidebar shortcut and the Apps tile wear (door S, apiVersion
// 29): the cards that wait for the person. That is Review (an agent finished,
// the person looks) plus the cards in Blocked that ask for a decision, on the
// boards of the workspaces where the Board is on. Doing is work under way and
// Blocked-by-another-card is the board's own wait, so neither is "waiting for
// you". A count of 0 clears the badge; the host draws nothing for it.
import { load, isLegacy } from "./rules.mjs";

export function waitingCount(store, onIds = null) {
  let n = 0;
  for (const b of Object.values(store.boards ?? {})) {
    if (isLegacy(b)) continue;
    if (onIds && !onIds.includes(b.workspace)) continue;
    for (const c of Object.values(b.cards ?? {})) {
      if (c.closed) continue;
      if (c.column === "review") n++;
      else if (c.column === "blocked" && (c.labels ?? []).includes("decision")) n++;
    }
  }
  return n;
}

const RESEND_MS = 5 * 60 * 1000;
let last = null, lastAt = 0;
// Sends the count when it changed, or every few minutes (the host may have
// cleared it when the extension was turned off and on). A refusal throws and
// the next pass asks again.
export async function badgeTick(dir, call, onIds = null, now = Date.now(), unlinked = 0) {
  const n = Math.min(9999, waitingCount(load(dir), onIds) + unlinked);
  if (n === last && now - lastAt < RESEND_MS) return n;
  await call("/api/ext/v1/badge", { method: "PUT", body: { count: n } });
  last = n; lastAt = now;
  return n;
}
export const resetBadge = () => { last = null; lastAt = 0; };
