// PCV (lane PC, cause 1) in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one): the picture check must see the state a measure check's steps reached, not the page as first loaded. The
// fixture page paints a large solid red panel only after its "Open panel" button is clicked. The driver's page picture (as loaded) has no red; the state picture of the measure visit (click, then read, at the PHONE size) is red where
// the panel is and is exactly the phone's size; the base code (no button) still gets a state picture, of the page as it is.
import { createServer, type Server } from "node:http";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, DEFAULT_PAGE_MEASURE_POLICY, jpegSizeOf, pageMeasureAssertionsOf, type PageMeasureCheck } from "../../packages/contracts/src/index.js";
import { createChromiumEvidenceDriver } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();

const PAGE = (withButton: boolean) => `<!doctype html><html><head><title>Panel</title><style>
  body { margin: 0; font: 16px sans-serif; background: #ffffff; }
  #panel { display: none; position: fixed; top: 120px; left: 0; right: 0; bottom: 0; background: #e00000; }
  #panel.open { display: block; }
</style></head><body><h1>Orders</h1>${withButton ? '<button type="button" onclick="document.getElementById(\'panel\').classList.add(\'open\')">Open panel</button>' : ""}<div id="panel" role="region" aria-label="Panel">Panel</div></body></html>`;
const CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["c1"], route: "/", viewport: { preset: "phone" }, steps: [{ do: "click", target: { role: "button", name: "Open panel" } }], expect: [{ kind: "visible", by: { role: "region", name: "Panel" } }] }];
const MEASURES = pageMeasureAssertionsOf(CHECKS);
const PHONE = DEFAULT_PAGE_MEASURE_POLICY.viewports["phone"]!;

let browser: Browser | undefined;
let server: Server | undefined;
let port = 0;
let page = PAGE(true);
beforeAll(async () => {
  if (!haveChromium) return;
  browser = await chromium.launch();
  server = createServer((_request, response) => { response.writeHead(200, { "content-type": "text/html" }).end(page); });
  await new Promise<void>((done) => { server!.listen(0, "127.0.0.1", done); });
  port = (server.address() as { port: number }).port;
});
afterAll(async () => { await browser?.close(); await new Promise<void>((done) => { if (server === undefined) done(); else server.close(() => done()); }); });

/** The colour of one pixel of a JPEG (x, y as fractions of its size), decoded by the browser. */
async function pixelOf(bytes: Uint8Array, x: number, y: number): Promise<{ r: number; g: number; b: number }> {
  const view = await browser!.newPage();
  try {
    return await view.evaluate<{ r: number; g: number; b: number }>(`(async () => {
      const image = new Image(); image.src = "data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}"; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d"); context.drawImage(image, 0, 0);
      const [r, g, b] = context.getImageData(Math.floor(image.width * ${String(x)}), Math.floor(image.height * ${String(y)}), 1, 1).data;
      return { r, g, b };
    })()`);
  } finally { await view.close(); }
}
const isRed = (pixel: { r: number; g: number; b: number }) => pixel.r > 180 && pixel.g < 70 && pixel.b < 70;
const driver = () => createChromiumEvidenceDriver({ browser: browser!, origin: `http://127.0.0.1:${String(port)}`, app: { start: async () => "ready", stop: async () => undefined } });
const capture = (side: "before" | "after", statePictures: boolean) => driver().capture(side, "/", { maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], timeoutMs: 15_000, measures: MEASURES, ...(statePictures ? { statePictures: true as const } : {}) });

describe.skipIf(skipWithoutChromium)("PCV in a real Chromium: the state picture is taken after the check's steps, at its screen size", () => {
  it("the page picture shows the page as loaded (no panel); the state picture shows the panel the click opened, at the phone's size", async () => {
    page = PAGE(true);
    const answer = await capture("after", true);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(jpegSizeOf(answer.bytes)).toEqual({ width: 1280, height: 720 });
    expect(isRed(await pixelOf(answer.bytes, 0.5, 0.7))).toBe(false);
    expect(answer.states).toHaveLength(1);
    const [state] = answer.states!;
    expect(state!.checks).toEqual(["pm1"]);
    expect(state!.viewport).toEqual(PHONE);
    expect(jpegSizeOf(state!.bytes)).toEqual({ width: PHONE.width, height: PHONE.height });
    expect(isRed(await pixelOf(state!.bytes, 0.5, 0.7))).toBe(true);
    // The measure check itself read the same state.
    expect(answer.measures?.[0]?.side.result).toBe("pass");
  }, 60_000);

  // FX3 item 4: the old code has no such button, so the click cannot be taken. A picture of the page as it is would be labelled "after the check's steps", which is false: none is taken, and there is no pair for the picture check to read.
  it("the base code (no button) gets no state picture, as its steps cannot be taken; none is taken when not asked either", async () => {
    page = PAGE(false);
    const base = await capture("before", true);
    expect(base.states ?? []).toHaveLength(0);
    expect((await capture("before", false)).states).toBeUndefined();
    // The same code with the button takes its steps and is pictured.
    page = PAGE(true);
    expect((await capture("before", true)).states).toHaveLength(1);
  }, 60_000);

});
