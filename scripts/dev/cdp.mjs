// Dev helper: drive a running Forge (started with --remote-debugging-port=9333) over CDP.
//   node scripts/dev/cdp.mjs shot out.png          screenshot of the window contents
//   node scripts/dev/cdp.mjs eval "js expression"  evaluate in the renderer, print JSON result
//   node scripts/dev/cdp.mjs click x y             synthesize a mouse click (CSS px)
//   node scripts/dev/cdp.mjs logs                  print console messages collected for 2 s
import fs from 'node:fs';
const [cmd, ...args] = process.argv.slice(2);
const targets = await (await fetch(`http://127.0.0.1:${process.env.CDP_PORT ?? 9333}/json`)).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const waits = new Map();
const logs = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); }
  if (d.method === 'Runtime.consoleAPICalled') logs.push(d.params.type + ': ' + d.params.args.map((a) => a.value ?? a.description).join(' '));
  if (d.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + JSON.stringify(d.params.exceptionDetails).slice(0, 800));
};
await new Promise((r) => (ws.onopen = r));
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
if (cmd === 'shot') {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(args[0], Buffer.from(r.result.data, 'base64'));
  console.log('saved', args[0]);
} else if (cmd === 'eval') {
  const r = await send('Runtime.evaluate', { expression: args.join(' '), awaitPromise: true, returnByValue: true });
  console.log(JSON.stringify(r.result.result?.value ?? r.result, null, 1)?.slice(0, 4000));
} else if (cmd === 'click') {
  const [x, y] = args.map(Number);
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  console.log('clicked');
} else if (cmd === 'logs') {
  await send('Runtime.enable');
  await new Promise((r) => setTimeout(r, 2000));
  console.log(logs.join('\n'));
}
ws.close();
