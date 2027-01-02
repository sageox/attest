// Local pages for judging how long a web step waits: one page composed by query.
//
//   load  static | fetch300 | chain | gap150 | gap400 | fade | skeleton
//         how the main content (#box, black, top-left quadrant) arrives
//   click instant | fetch300 | skeleton | fade
//         what pressing #b does before #cbox (black, top-right quadrant) is final
//   btn   now | late600 | disabled600 | handler300 | handlerscript300
//         when #b is rendered, enabled, or given its click handler
//   bg    poll200, pollslow, ws, sse, hmr, spinner, animinf, animlong, anim900
//         activity that never (or slowly) stops and is not content
//
// The page stamps its own ground truth: `__finalAt` and `__clickFinalAt` (epoch ms the pixels
// were final) and `__clicks` (how often the click handler ran).
import { createHash } from "node:crypto";
import { type IncomingMessage, createServer } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title><style>
html,body{margin:0;background:#fff;font:14px system-ui}
#box,#cbox{position:fixed;top:0;width:50vw;height:50vh;background:#000;display:none}
#box{left:0}#cbox{left:50vw}
.on{display:block!important}
.fade{display:block!important;animation:fade 300ms linear both}
@keyframes fade{from{opacity:0}to{opacity:1}}
#b{position:fixed;left:20px;top:60vh;padding:12px}
.sk{position:fixed;left:200px;top:60vh;width:120px;height:20px;background:#eee}
#spin{position:fixed;right:8px;bottom:8px;width:16px;height:16px;border:2px solid #999;border-top-color:transparent;border-radius:50%}
.inf{animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
#along{position:fixed;right:40px;bottom:8px;width:8px;height:8px;background:#c33;animation:drift 8s linear both}
#a900{position:fixed;right:60px;bottom:8px;width:8px;height:8px;background:#36c;animation:drift 900ms linear both}
@keyframes drift{to{transform:translateX(-200px)}}
</style></head><body>
<div id="box"></div><div id="cbox"></div>
<div id="sk" class="sk" aria-busy="true" hidden></div>
<script>
var q=new URLSearchParams(location.search),L=q.get("load")||"static",C=q.get("click")||"instant",B=q.get("btn")||"now",G=(q.get("bg")||"").split(",");
var box=document.getElementById("box"),cbox=document.getElementById("cbox"),sk=document.getElementById("sk");
window.__clicks=0;
function now(){return performance.timeOrigin+performance.now()}
// "painted final": two frames after the last change, or after the fade's own end
function stamp(name,el,cls){el.className=cls;var done=function(){requestAnimationFrame(function(){requestAnimationFrame(function(){window[name]=now()})})};
  if(cls==="fade")el.addEventListener("animationend",done,{once:true});else done()}
function get(ms){return fetch("/slow?ms="+ms)}
function gql(n,ms){return fetch("/graphql",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({query:"query Q"+n+"{item"+n+"}",ms:ms})})}
function arrive(kind,name,el){
  if(kind==="static"||kind==="instant")stamp(name,el,"on");
  else if(kind==="fetch300")get(300).then(function(){stamp(name,el,"on")});
  else if(kind==="slowbody")fetch("/body?first=0&n=1&gap=1000").then(function(r){return r.json()}).then(function(){stamp(name,el,"on")});
  else if(kind==="chunked")fetch("/body?first=1&n=6&gap=200").then(function(r){return r.json()}).then(function(){stamp(name,el,"on")});
  else if(kind==="repost"){el.className="";fetch("/count",{method:"POST",headers:{"content-type":"application/json"},body:'{"op":"increment"}'}).then(function(){stamp(name,el,"on")})}
  else if(kind==="savedownload"||kind==="save204"){el.className="";get(1200).then(function(){stamp(name,el,"on")});location.href=kind==="save204"?"/nocontent":"/download"}
  else if(kind==="refetch"){el.className="";fetch("/todos").then(function(){stamp(name,el,"on")})}
  else if(kind==="save2400"){el.className="";get(2400).then(function(){stamp(name,el,"on")})}
  else if(kind==="fetch3000")get(3000).then(function(){stamp(name,el,"on")});
  else if(kind==="graphql5")gql(1,50).then(function(){return gql(2,50)}).then(function(){return gql(3,50)}).then(function(){return gql(4,50)}).then(function(){return gql(5,900)}).then(function(){stamp(name,el,"on")});
  else if(kind==="chain")get(200).then(function(){return get(200)}).then(function(){return get(200)}).then(function(){stamp(name,el,"on")});
  else if(kind==="gap150"||kind==="gap400")addEventListener("load",function(){setTimeout(function(){get(200).then(function(){stamp(name,el,"on")})},kind==="gap150"?150:400)});
  else if(kind==="fade")(name==="__finalAt"?get(200):Promise.resolve()).then(function(){stamp(name,el,"fade")});
  else if(kind==="skeleton"){sk.hidden=false;setTimeout(function(){sk.hidden=true;stamp(name,el,"on")},400)}
}
arrive(L,"__finalAt",box);
function handler(){window.__clicks++;arrive(C,"__clickFinalAt",cbox)}
function mk(disabled){var b=document.createElement("button");b.id="b";b.textContent="Go";b.disabled=!!disabled;document.body.appendChild(b);return b}
if(B==="now")mk().onclick=handler;
else if(B==="late600")setTimeout(function(){mk().onclick=handler},600);
else if(B==="disabled600"){var d=mk(true);d.onclick=handler;setTimeout(function(){d.disabled=false},600)}
else if(B==="handler300"){var h=mk();setTimeout(function(){h.onclick=handler},300)}
else if(B==="handlerscript300"){mk();window.__hydrate=function(){document.getElementById("b").onclick=handler};var s=document.createElement("script");s.src="/hydrate.js?ms=300";document.head.appendChild(s)}
var R=q.get("redirect");
if(R)addEventListener("load",function(){setTimeout(function(){location.replace("/landed?load=fetch300")},Number(R))});
if(G.indexOf("fetchstream")>=0)fetch("/body?first=1&n=0&gap=200").then(function(r){var rd=r.body.getReader();(function pump(){rd.read().then(function(x){if(!x.done)pump()})})()});
// background activity
if(G.indexOf("poll200")>=0)setInterval(function(){fetch("/poll?ms=20")},200);
if(G.indexOf("pollslow")>=0)setInterval(function(){fetch("/poll?ms=150")},200);
if(G.indexOf("ws")>=0)window.__ws=new WebSocket("ws://"+location.host+"/ws");
if(G.indexOf("sse")>=0)window.__es=new EventSource("/sse");
if(G.indexOf("hmr")>=0){window.__hmr=new WebSocket("ws://"+location.host+"/__hmr");(function lp(){fetch("/__hmr/poll").then(lp,function(){})})()}
if(G.indexOf("spinner")>=0){var sp=document.createElement("div");sp.id="spin";sp.className="inf";sp.setAttribute("aria-busy","true");document.body.appendChild(sp)}
if(G.indexOf("animinf")>=0){var ai=document.createElement("div");ai.id="spin";ai.className="inf";document.body.appendChild(ai)}
if(G.indexOf("animlong")>=0){var al=document.createElement("div");al.id="along";document.body.appendChild(al)}
if(G.indexOf("anim900")>=0){var a9=document.createElement("div");a9.id="a900";document.body.appendChild(a9)}
</script></body></html>`;

/** Named scenarios both engines are judged on. `click: true` means: goto, then click #b. */
export const SCENARIOS: Record<string, { q: string; click?: true }> = {
  // --- a page that simply is done
  static: { q: "load=static", click: true as const },
  // --- content that arrives late (the screenshot must wait for it)
  "spa-fetch": { q: "load=fetch300" },
  "spa-chain": { q: "load=chain" },
  "spa-fade": { q: "load=fade" },
  "spa-skeleton": { q: "load=skeleton" },
  // one URL for every call (GraphQL, tRPC, JSON-RPC): five different POSTs, the last one slow
  "spa-graphql": { q: "load=graphql5" },
  "click-graphql": { q: "click=graphql5", click: true as const },
  // a genuinely slow first fetch: a goto has always allowed up to 5 s for it
  "spa-slow-fetch": { q: "load=fetch3000" },
  // headers at once, the body a second later: the page draws only after response.json()
  "spa-slow-body": { q: "load=slowbody" },
  "spa-chunked-body": { q: "load=chunked" },
  // the same POST from every click (an increment button)
  "click-repost": { q: "click=repost", click: true as const },
  // a fetch whose body never ends, read chunk by chunk; nothing declares it a stream
  "bg-fetch-stream": { q: "bg=fetchstream", click: true as const },
  // the app sends the visitor elsewhere a beat after load (an auth guard): the step is the page it lands on
  "spa-client-redirect": { q: "redirect=300" },
  // every click refetches the same list with the same request; each one must be waited for
  "click-refetch": { q: "click=refetch", click: true as const },
  // a save is running when the click also starts a navigation the page never makes
  "click-save-download": { q: "click=savedownload", click: true as const },
  "click-save-204": { q: "click=save204", click: true as const },
  // a save slower than one step waits for; the step after it must not photograph the loading state in silence
  "click-slow-save": { q: "click=save2400", click: true as const },
  "mount-gap-150": { q: "load=gap150" },
  "mount-gap-400": { q: "load=gap400" },
  "click-fetch": { q: "click=fetch300", click: true as const },
  "click-skeleton": { q: "click=skeleton", click: true as const },
  "click-fade": { q: "click=fade", click: true as const },
  // --- a page that is done but never goes quiet (nothing should be waited for)
  "bg-poll200": { q: "bg=poll200", click: true as const },
  "bg-pollslow": { q: "bg=pollslow", click: true as const },
  "bg-ws": { q: "bg=ws", click: true as const },
  "bg-sse": { q: "bg=sse", click: true as const },
  "bg-hmr": { q: "bg=hmr", click: true as const },
  "bg-spinner": { q: "bg=spinner", click: true as const },
  "bg-animinf": { q: "bg=animinf", click: true as const },
  "bg-animlong": { q: "bg=animlong", click: true as const },
  "bg-anim900": { q: "bg=anim900", click: true as const },
  "bg-devserver": { q: "bg=hmr,poll200,animinf&click=fetch300", click: true as const },
  // --- a button that is not ready when the page is (click must not be lost or flaky)
  "btn-late": { q: "btn=late600", click: true as const },
  "btn-disabled": { q: "btn=disabled600", click: true as const },
  "btn-handler-script": { q: "btn=handlerscript300", click: true as const },
  // adversarial: visible, enabled, no network, no DOM change, handler attached by a bare timer
  "btn-handler-timer": { q: "btn=handler300", click: true as const },
};

function acceptWebSocket(req: IncomingMessage, socket: Duplex): void {
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  // An unmasked text frame, "tick".
  const frame = Buffer.from([0x81, 0x04, 0x74, 0x69, 0x63, 0x6b]);
  const timer = setInterval(() => {
    if (socket.writable) socket.write(frame);
  }, 100);
  const stop = () => clearInterval(timer);
  socket.on("close", stop);
  socket.on("error", stop);
}

export interface WaitFixtures {
  origin: string;
  url(name: string): string;
  close(): void;
}

export function startWaitFixtures(): Promise<WaitFixtures> {
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const ms = Number(u.searchParams.get("ms") ?? 0);
    res.setHeader("cache-control", "no-store");
    if (u.pathname === "/body") {
      // Headers leave at once; the JSON body follows in `n` pieces, `gap` ms apart. n=0 never ends.
      const pieces = Number(u.searchParams.get("n") ?? 1);
      const gap = Number(u.searchParams.get("gap") ?? 200);
      res.setHeader("content-type", pieces === 0 ? "application/octet-stream" : "application/json");
      res.flushHeaders();
      if (u.searchParams.get("first") === "1") res.write(pieces === 0 ? "." : "[0");
      else if (pieces !== 0) res.write("[");
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        if (pieces !== 0 && sent >= pieces) {
          clearInterval(timer);
          res.end(`${u.searchParams.get("first") === "1" ? "," : ""}${sent}]`);
        } else res.write(pieces === 0 ? "." : `,${sent}`);
      }, gap);
      res.on("close", () => clearInterval(timer));
      return;
    }
    if (u.pathname === "/count") {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end("{}");
      }, 350);
      return;
    }
    if (u.pathname === "/nocontent") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (u.pathname === "/download") {
      res.setHeader("content-type", "text/csv");
      res.setHeader("content-disposition", 'attachment; filename="report.csv"');
      res.end("a,b\n1,2\n");
      return;
    }
    if (u.pathname === "/todos") {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end("[]");
      }, 350);
      return;
    }
    if (u.pathname === "/slow" || u.pathname === "/poll") {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end("{}");
      }, ms);
      return;
    }
    if (u.pathname === "/graphql") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        let wait = 0;
        try {
          wait = Number((JSON.parse(body) as { ms?: unknown }).ms ?? 0);
        } catch {
          wait = 0;
        }
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          res.end('{"data":{}}');
        }, wait);
      });
      return;
    }
    if (u.pathname === "/hydrate.js") {
      setTimeout(() => {
        res.setHeader("content-type", "text/javascript");
        res.end("window.__hydrate&&window.__hydrate();");
      }, ms);
      return;
    }
    // A long poll that is never answered.
    if (u.pathname === "/__hmr/poll") return;
    if (u.pathname === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
      const timer = setInterval(() => res.write("data: tick\n\n"), 100);
      req.on("close", () => clearInterval(timer));
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(PAGE);
  });
  server.on("upgrade", acceptWebSocket);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixtures did not bind");
      const origin = `http://127.0.0.1:${address.port}`;
      resolve({
        origin,
        url: (name) => {
          const scenario = SCENARIOS[name];
          if (scenario === undefined) throw new Error(`no wait fixture named ${name}`);
          return `${origin}/app?${scenario.q}`;
        },
        close: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    }),
  );
}
