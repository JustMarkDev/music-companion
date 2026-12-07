#!/usr/bin/env bun
/**
 * Ardia CLI end-to-end smoke test for the browser preview.
 *
 * Ardia drives a real Chromium tab, so this runs on macOS and Linux where the
 * `ardia` CLI is installed. It starts the Vite dev server on a scratch port,
 * opens the preview in a background tab, checks the overlay and settings, and
 * fails on uncaught page errors or console errors.
 *
 * Usage: bun run test:e2e
 *        E2E_BASE_URL=http://127.0.0.1:1421 bun run test:e2e
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const host = "127.0.0.1";
const port = Number(process.env.E2E_PORT ?? 1422);
const baseUrl = (process.env.E2E_BASE_URL ?? `http://${host}:${port}`).replace(/\/$/, "");
const session = process.env.E2E_SESSION ?? "music-companion-e2e";
const appUrl = `${baseUrl}/`;
const settingsUrl = `${baseUrl}/?view=settings`;

let devServer = null;
let passed = 0;

function check(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
  passed += 1;
  console.log(`  ok  ${message}`);
}

function checkEqual(actual, expected, message) {
  check(
    Object.is(actual, expected),
    `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
  );
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: root,
        env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function ardia(args) {
  const result = await run("ardia", ["browse", "--session", session, "--json", ...args]);
  const output = result.stdout.trim();
  if (result.code !== 0) {
    const detail = (result.stderr || output || "no output").trim();
    throw new Error(`ardia browse ${args.join(" ")} failed (exit ${result.code}): ${detail}`);
  }

  let response;
  try {
    response = JSON.parse(output);
  } catch {
    throw new Error(`ardia browse ${args.join(" ")} did not print JSON: ${output.slice(0, 500)}`);
  }
  if (response?.success !== true) {
    const detail =
      typeof response?.error === "string"
        ? response.error
        : JSON.stringify(response?.error ?? response);
    throw new Error(`ardia browse ${args.join(" ")} failed: ${detail}`);
  }
  return response.data;
}

async function pageEval(expression) {
  const data = await ardia(["eval", expression]);
  return data?.result;
}

async function text(selector) {
  const data = await ardia(["get", "text", selector]);
  if (typeof data?.text !== "string") {
    throw new Error(`get text ${selector} returned no text: ${JSON.stringify(data)}`);
  }
  return data.text;
}

async function count(selector) {
  const data = await ardia(["get", "count", selector]);
  if (typeof data?.count !== "number") {
    throw new Error(`get count ${selector} returned no count: ${JSON.stringify(data)}`);
  }
  return data.count;
}

async function visible(selector) {
  const data = await ardia(["is", "visible", selector]);
  if (typeof data?.visible !== "boolean") {
    throw new Error(`is visible ${selector} returned no state: ${JSON.stringify(data)}`);
  }
  return data.visible;
}

async function waitForFunction(expression) {
  await ardia(["wait", "--fn", expression]);
}

async function serverIsUp() {
  try {
    const response = await fetch(appUrl, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function startDevServer() {
  if (await serverIsUp()) {
    console.log(`Using the dev server already running at ${baseUrl}`);
    return null;
  }

  const vp = join(root, "node_modules", "vite-plus", "bin", "vp");
  if (!existsSync(vp)) {
    throw new Error(`Vite+ is not installed at ${vp}. Run bun install first.`);
  }

  console.log(`Starting the dev server at ${baseUrl}`);
  const child = spawn(process.execPath, [vp, "dev", "--host", host, "--port", String(port)], {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let output = "";
  const collect = (chunk) => {
    output = (output + chunk).slice(-4_000);
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`The dev server exited before it was ready:\n${output}`);
    }
    if (await serverIsUp()) {
      return { child, output: () => output };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  await stopDevServer({ child });
  throw new Error(`The dev server did not answer at ${appUrl} within 30 s:\n${output}`);
}

async function stopDevServer(server) {
  if (!server || server.child.exitCode !== null) {
    return;
  }
  const send = (signal) => {
    try {
      if (process.platform === "win32") {
        server.child.kill(signal);
      } else {
        process.kill(-server.child.pid, signal);
      }
    } catch {
      try {
        server.child.kill(signal);
      } catch {
        // It already exited.
      }
    }
  };
  send("SIGTERM");
  await Promise.race([
    new Promise((resolve) => server.child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
  if (server.child.exitCode === null) {
    send("SIGKILL");
  }
}

async function assertArdiaAvailable() {
  try {
    const result = await run("ardia", ["--version"]);
    if (result.code !== 0) {
      throw new Error((result.stderr || result.stdout).trim());
    }
    console.log(`Ardia CLI: ${result.stdout.trim()}`);
  } catch (error) {
    throw new Error(
      [
        "The ardia CLI is not available.",
        "Install Ardia (https://ardia.dev/cli), enable Settings > Plugins > Command Line,",
        "and make sure `ardia --version` works. The Ardia E2E runs on macOS and Linux.",
        error instanceof Error ? error.message : String(error),
      ].join("\n"),
    );
  }
}

async function smoke() {
  await assertArdiaAvailable();

  devServer = await startDevServer();

  // Start from the app's default settings even when this origin was used before.
  await ardia(["open", appUrl, "--capture-console"]);
  await ardia(["storage", "local", "clear"]);
  await ardia(["reload"]);
  await waitForFunction("document.querySelectorAll('.lyric-line').length >= 6");

  console.log("Overlay");
  checkEqual((await ardia(["get", "title"]))?.title, "Music Companion", "page title");
  checkEqual((await text("#title")).trim(), "Midnight Driver", "demo track title");
  checkEqual((await text("#artist")).trim(), "Music Companion", "demo artist");
  check((await count(".lyric-line")) >= 6, "demo lyrics render at least six lines");
  checkEqual(await count(".lyric-line.active"), 1, "exactly one lyric line is active");
  check((await count(".lyric-word")) > 0, "word-timed lyrics render word spans");
  const lyricLines = await pageEval(
    "[...document.querySelectorAll('.lyric-line .lyric-main')].map((line) => line.textContent.trim())",
  );
  check(
    lyricLines.includes("Floating over work and play"),
    `the demo lyrics include the expected line, got ${JSON.stringify(lyricLines)}`,
  );
  check(
    lyricLines.includes("Every line finds its light"),
    `the demo lyrics include the second expected line, got ${JSON.stringify(lyricLines)}`,
  );
  check(
    await pageEval(
      "[...document.querySelectorAll('.lyric-line .lyric-main')].every((line) => line.textContent.trim().length > 0)",
    ),
    "every lyric line has text",
  );

  console.log("Settings");
  await ardia(["click", "#settings-toggle"]);
  checkEqual(await visible("#settings-panel"), true, "the settings panel opens");
  checkEqual(await count("[data-settings-tab]"), 4, "the settings panel has four tabs");
  await ardia(["click", "#tab-lyrics"]);
  checkEqual(await visible("#page-lyrics"), true, "the Lyrics tab shows its page");
  checkEqual(
    (await text("#page-lyrics h3")).trim(),
    "How lyrics are written",
    "the Lyrics tab has its heading",
  );
  await ardia(["check", "#show-translation"]);
  await ardia(["click", '[data-settings-action="close"]']);
  checkEqual(await visible("#settings-panel"), false, "the settings panel closes");
  checkEqual(await count(".lyric-translation"), 1, "the translation setting shows a translation");

  console.log("Settings window");
  await ardia(["open", settingsUrl]);
  await waitForFunction("document.body.classList.contains('settings-window')");
  checkEqual(await visible("#settings-panel"), true, "the settings window opens the panel");
  checkEqual(await count("[data-settings-tab]"), 4, "the settings window has four tabs");
  checkEqual(await visible("#page-look"), true, "the Look page is shown by default");

  console.log("Browser errors");
  const pageErrors = (await ardia(["errors"]))?.errors ?? [];
  checkEqual(pageErrors.length, 0, "the page has no uncaught errors");
  const messages = (await ardia(["console"]))?.messages ?? [];
  const consoleErrors = messages.filter((message) => message.type === "error");
  checkEqual(consoleErrors.length, 0, "the page has no console errors");
}

try {
  await smoke();
  console.log(`\nArdia E2E passed: ${passed} checks against ${baseUrl}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`\nArdia E2E failed: ${message}`);
  if (devServer) {
    const output = devServer.output().trim();
    if (output) {
      console.error("\nDev server output:\n" + output);
    }
  }
  process.exitCode = 1;
} finally {
  try {
    await ardia(["close"]);
  } catch {
    // The session may never have opened.
  }
  await stopDevServer(devServer);
}
