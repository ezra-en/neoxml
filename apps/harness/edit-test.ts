// End-to-end editing harness test: select -> Moveable drag -> undo/redo -> API edits -> save.
// Usage: bun run harness/edit-test.ts
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { startServer } from "./server.ts";

async function launchChromium() {
  const envExe = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (envExe && existsSync(envExe)) {
    return chromium.launch({ headless: true, executablePath: envExe });
  }
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    const cacheRoot = join(process.env.LOCALAPPDATA ?? "", "ms-playwright");
    if (existsSync(cacheRoot)) {
      const dirs = readdirSync(cacheRoot)
        .filter((d) => d.startsWith("chromium_headless_shell-"))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const exe = join(cacheRoot, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe");
        if (existsSync(exe)) {
          console.log(`[edit-test] using existing chromium: ${exe}`);
          return chromium.launch({ headless: true, executablePath: exe });
        }
      }
    }
    throw err;
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${message}`);
}

const server = startServer({ port: 4872 });
const baseUrl = `http://localhost:${server.port}`;
const browser = await launchChromium();
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
    console.error("[browser error]", err);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("[browser console]", msg.text());
  });

  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => window.__neoxmlHarness!.ready);
  await page.evaluate(() => window.__neoxmlHarness!.showSlide(2));
  await page.waitForTimeout(100);

  // Enable edit mode through the real button.
  await page.click('[data-testid="mode-edit"]');
  assert(await page.evaluate(() => window.__neoxmlHarness!.edit.isEnabled()), "edit mode enabled");

  // Click the center of "LITTLE PREACHER" (id 101 on MAHC slide 2, 1280x720 scene).
  const canvasBox = await page.locator('[data-testid="slide-canvas"]').boundingBox();
  assert(canvasBox, "canvas visible");
  const sceneW = 1280;
  const sceneH = 720;
  const targetScene = { x: 640, y: 336 };
  const clickX = canvasBox.x + (targetScene.x / sceneW) * canvasBox.width;
  const clickY = canvasBox.y + (targetScene.y / sceneH) * canvasBox.height;
  await page.mouse.click(clickX, clickY);
  await page.waitForTimeout(150);

  const initialSelection = await page.evaluate(() => window.__neoxmlHarness!.edit.getSelection());
  console.log("[edit-test] selection after canvas click:", initialSelection && `${initialSelection.kind}#${initialSelection.id}`);
  assert(initialSelection && initialSelection.id === "101", "canvas click selects shape 101");
  const initial = { ...initialSelection.transform };

  // --- Moveable resize handle (SE) on the initial selection ---
  const seHandle = page.locator(".moveable-control.moveable-se").first();
  assert((await seHandle.count()) > 0, "SE resize handle visible");
  const hb = await seHandle.boundingBox();
  assert(hb, "SE handle has a bounding box");
  {
    const hx = hb.x + hb.width / 2;
    const hy = hb.y + hb.height / 2;
    await page.mouse.move(hx, hy);
    await page.mouse.down();
    await page.mouse.move(hx - 60, hy - 20, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    const afterResize = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
    console.log(
      `[edit-test] resize: dw=${(afterResize!.width - initial.width).toFixed(1)} dh=${(afterResize!.height - initial.height).toFixed(1)} scene px`,
    );
    assert(afterResize && afterResize.width < initial.width - 5, "resize reduced width");
    assert(afterResize && afterResize.height < initial.height - 2, "resize reduced height");
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(150);
    const restored = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
    assert(restored && Math.abs(restored.width - initial.width) < 0.6, "undo restores original width");
    assert(restored && Math.abs(restored.height - initial.height) < 0.6, "undo restores original height");
  }

  // --- Real Moveable drag (stay on-slide so the SE handle remains visible) ---
  const proxy = await page.evaluate(() => window.__neoxmlHarness!.edit.getProxyRect());
  assert(proxy, "proxy rect available");
  const centerX = proxy.left + proxy.width / 2;
  const centerY = proxy.top + proxy.height / 2;
  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  await page.mouse.move(centerX + 40, centerY + 35, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(250);

  const afterDrag = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
  const displayScale = canvasBox.width / sceneW;
  console.log(
    `[edit-test] drag: dx=${(afterDrag!.x - initial.x).toFixed(1)} dy=${(afterDrag!.y - initial.y).toFixed(1)} scene px (expected ~${(40 / displayScale).toFixed(1)}, ${(35 / displayScale).toFixed(1)})`,
  );
  assert(afterDrag && Math.abs(afterDrag.x - (initial.x + 40 / displayScale)) < 8, "drag x moved by pointer delta");
  assert(afterDrag && Math.abs(afterDrag.y - (initial.y + 35 / displayScale)) < 8, "drag y moved by pointer delta");
  assert(await page.evaluate(() => window.__neoxmlHarness!.edit.isModified()), "document marked modified");
  const hist1 = await page.evaluate(() => window.__neoxmlHarness!.edit.getHistory());
  assert(hist1.undoDepth === 1 && hist1.canUndo, "one undo entry after drag");
  const previewMs = await page.evaluate(() => window.__neoxmlHarness!.edit.getLastPreviewMs());
  console.log(`[edit-test] preview frame time: ${previewMs} ms`);

  // --- Keyboard undo / redo ---
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(150);
  const afterUndo = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
  assert(afterUndo && Math.abs(afterUndo.x - initial.x) < 0.6, "undo restores original x");
  assert(afterUndo && Math.abs(afterUndo.y - initial.y) < 0.6, "undo restores original y");
  await page.keyboard.press("Control+Shift+z");
  await page.waitForTimeout(150);
  const afterRedo = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
  assert(afterRedo && Math.abs(afterRedo.x - afterDrag!.x) < 0.6, "redo restores dragged x");

  // --- API transform update (rotation, resize) + preview + undo ---
  const rotRes = await page.evaluate(async () => {
    const api = window.__neoxmlHarness!;
    await api.edit.updateSelected({ rotation: 12.5, width: 900 });
    const t = api.edit.getNodeTransform("101");
    const sel = api.edit.getSelection();
    return { t, sel };
  });
  assert(rotRes.t && Math.abs(rotRes.t.rotation - 12.5) < 0.01, "rotation updated");
  assert(rotRes.t && Math.abs(rotRes.t.width - 900) < 0.6, "width updated");
  await page.evaluate(() => window.__neoxmlHarness!.edit.previewSelected({ x: 100, y: 100 }));
  const selAfterPreview = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
  assert(selAfterPreview && Math.abs(selAfterPreview.x - 100) < 0.6, "preview mutates scene");
  // Preview must not have touched XML/history; undo should revert the rotation commit (and discard preview).
  const histBeforeUndo = await page.evaluate(() => window.__neoxmlHarness!.edit.getHistory());
  const undoOk = await page.evaluate(() => window.__neoxmlHarness!.edit.undo());
  assert(undoOk, "undo succeeded");
  const afterUndo2 = await page.evaluate(() => window.__neoxmlHarness!.edit.getNodeTransform("101"));
  assert(afterUndo2 && Math.abs(afterUndo2.rotation - afterRedo!.rotation) < 0.01, "undo reverts rotation commit");
  console.log(`[edit-test] history before undo: ${JSON.stringify(histBeforeUndo)}`);

  // --- Save via API (no download) ---
  const saved = await page.evaluate(() => window.__neoxmlHarness!.edit.save());
  console.log(`[edit-test] saved edited deck: ${saved.bytes} bytes in ${saved.ms} ms`);
  assert(saved.bytes > 40_000_000, "saved bytes look like the full deck");

  const errors = await page.evaluate(() => window.__neoxmlHarness!.errors);
  const allErrors = [...pageErrors, ...errors];
  if (allErrors.length) {
    console.error("[edit-test] errors:", allErrors);
    failed = true;
  }
  console.log(failed ? "[edit-test] FAILED (browser errors)" : "[edit-test] PASS");
} catch (err) {
  console.error("[edit-test] FAILED:", err);
  failed = true;
} finally {
  await browser.close();
  server.stop(true);
}

if (failed) process.exit(1);
