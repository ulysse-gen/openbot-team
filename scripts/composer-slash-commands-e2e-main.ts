import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";

const [bundleDir, reportPath] = process.argv.slice(-2);
if (!bundleDir || !reportPath || !bundleDir.startsWith("/") || !reportPath.startsWith("/")) {
  process.stderr.write("usage: composer-slash-commands-e2e-main <bundleDir> <reportPath>");
  process.exit(1);
}

const driverSource = readFileSync(join(bundleDir, "driver.mjs"), "utf8");

const server = createServer((request, response) => {
  if ((request.url ?? "").includes("driver.mjs")) {
    response.setHeader("content-type", "text/javascript; charset=utf-8");
    response.end(driverSource);
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end('<html><body><script type="module" src="/driver.mjs"></script></body></html>');
});

let lines = "";
let written = false;
let poll: ReturnType<typeof setInterval> | undefined;
const finish = (payload: string | null): void => {
  if (written) return;
  written = true;
  if (poll) clearInterval(poll);
  server.close();
  if (payload === null) {
    process.stderr.write(lines);
    process.exit(1);
  }
  writeFileSync(reportPath, payload);
  process.exit(0);
};

app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false });
  win.webContents.on("console-message", (details) => {
    const message =
      typeof details === "object" && details !== null && "message" in details ? details.message : String(details);
    lines += `${message}\n`;
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address === null || typeof address === "string") {
      finish(null);
      return;
    }
    poll = setInterval(() => {
      void win.webContents
        .executeJavaScript("globalThis.__COMPOSER_SLASH_E2E__", true)
        .then((value: unknown) => {
          if (typeof value === "string") finish(value);
        })
        .catch(() => {});
    }, 250);
    void win.loadURL(`http://127.0.0.1:${address.port}/`).catch((error: unknown) => {
      lines += `${String(error)}\n`;
      finish(null);
    });
  });
});

setTimeout(() => finish(null), 60_000);
