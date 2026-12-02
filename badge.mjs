// The count the sidebar shortcut and the Apps tile wear (door S, apiVersion
// 29): the cards that wait for the person. That is Review (an agent finished,
// the person looks) plus the cards in Blocked that ask for a decision. Doing
// is work under way and Blocked-by-another-card is the board's own wait, so
// neither is "waiting for you". A count of 0 clears the badge; the host
// draws nothing for it, never a "0".
import { load, isLegacy } from "./rules.mjs";

export function waitingCount(store) {
  let n = 0;
  for (const b of Object.values(store.boards ?? {})) {
    if (isLegacy(b)) continue;
    for (const c of Object.values(b.cards ?? {})) {
      if (c.column === "review") n++;
      else if (c.column === "blocked" && (c.labels ?? []).includes("decision")) n++;
    }
  }
  return n;
}

let last = null;
// Sends the count when it changed since the last send. A host without door S
// (older, or the call refused) throws: the next pass asks again.
export async function badgeTick(dir, call) {
  const n = Math.min(9999, waitingCount(load(dir)));
  if (n === last) return n;
  await call("/api/ext/v1/badge", { method: "PUT", body: { count: n } });
  last = n;
  return n;
}
export const resetBadge = () => { last = null; };
