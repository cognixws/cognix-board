// board executor: reads the call the host writes on stdin and answers on
// stdout (picode-tools/1). Since 0.10.0 the cards live in the extension's
// database, which only its process writes (ADR-0230 item 8), so the
// executor hands every call to the process: the port and a key the process
// writes, readable by this account only, to <dataDir>/process.json when it
// starts (tools.mjs runs the call there). No PiCode imports, no database.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";

const say = (text) => process.stdout.write(JSON.stringify({ content: [{ type: "text", text }], isError: true }));
const AWAY = "The Board isn't running right now (it starts again by itself). Try again in a minute; nothing was changed.";
const WAIT_MS = 25000;

let text = "";
for await (const chunk of process.stdin) text += chunk;

let req;
try { req = JSON.parse(text); } catch { say("Unparseable tool request."); process.exit(0); }
const dataDir = req?.context?.dataDir;
if (!dataDir) { say("No data dir in caller context."); process.exit(0); }

let door;
try { door = JSON.parse(readFileSync(join(dataDir, "process.json"), "utf8")); } catch { say(AWAY); process.exit(0); }
if (!Number.isInteger(door?.port) || !door?.key) { say(AWAY); process.exit(0); }
// A file a process that died hard left behind: its port may be anyone's now.
try { process.kill(door.pid, 0); } catch (e) { if (e.code === "ESRCH") { say(AWAY); process.exit(0); } }

const body = JSON.stringify(req);
const answer = await new Promise((resolve) => {
  const r = request({ host: "127.0.0.1", port: door.port, path: "/tool", method: "POST", timeout: WAIT_MS,
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-board-tool-key": door.key } }, (res) => {
    let data = "";
    res.setEncoding("utf8");
    res.on("data", (c) => { data += c; });
    res.on("end", () => resolve({ status: res.statusCode, data }));
  });
  r.on("timeout", () => r.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
  // Refused before it was sent: nothing changed. Lost after: it may have.
  r.on("error", (e) => resolve(e.code === "ECONNREFUSED" ? {} : { lost: true }));
  r.end(body);
});

if (answer.lost) say("The Board didn't answer in time, so this call may or may not have gone through. List the card before you try again.");
else if (!answer.data && answer.status === undefined) say(AWAY);
else {
  let out = null;
  try { out = JSON.parse(answer.data); } catch { /* answered below */ }
  if (out && Array.isArray(out.content)) process.stdout.write(JSON.stringify(out));
  else say(out?.error || AWAY);
}
