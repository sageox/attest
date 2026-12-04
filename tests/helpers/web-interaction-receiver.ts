import { createServer } from "node:http";
import { z } from "zod";

export const interactionReceiptSchema = z.strictObject({
  value: z.string(),
  submits: z.number(),
  pointerdowns: z.number(),
});

export async function interactionReceiver(host: string) {
  const receipts: z.infer<typeof interactionReceiptSchema>[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/receipt") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsed = interactionReceiptSchema.safeParse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
      if (!parsed.success) {
        res.writeHead(400);
        res.end("invalid receipt");
        return;
      }
      receipts.push(parsed.data);
      res.end("acknowledged");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><button id="menu">Open form</button><main hidden>
      <input id="consumed"><span id="consumed-result"></span>
      <form><input id="name" value="old"><button id="submit">Submit</button></form><output></output></main><script>
      let pointerdowns=0, submits=0, state='old';
      menu.addEventListener('pointerdown', () => { pointerdowns++; document.querySelector('main').hidden=false; });
      document.querySelector('#name').addEventListener('input', e => {state=e.target.value; e.target.value=state;});
      document.querySelector('#consumed').addEventListener('input', e => {
        document.querySelector('#consumed-result').textContent = e.target.value;
        e.target.remove();
      });
      document.querySelector('form').addEventListener('submit', async e => {
        e.preventDefault(); submits++;
        await fetch('/receipt', {method:'POST', body:JSON.stringify({value:state,submits,pointerdowns})});
        const output=document.querySelector('output'); output.id='ack'; output.textContent='Acknowledged';
      });</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Receiver did not bind");
  return {
    url: `http://${host}:${address.port}`,
    receipts,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
